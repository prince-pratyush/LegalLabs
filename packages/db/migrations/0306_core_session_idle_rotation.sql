-- Idle timeout and hourly rotation of sessions (SEC-008, SEC-009). A session unused for longer
-- than the idle limit stops resolving; guests keep their 24 hour limit without sliding. A rotated
-- session answers to its old token until the new one is first used, then for 30 seconds more, and
-- never for more than ten minutes, so a response lost on the way doesn't sign anyone out.
alter table core.session
  add column last_seen_at timestamptz not null default now(),
  add column rotated_at timestamptz not null default now(),
  add column previous_hash bytea check (octet_length(previous_hash) = 32),
  add column previous_until timestamptz,
  -- A session handed to an add-in pane keeps one token: the pane could not learn a new one.
  add column pinned boolean not null default false;
create index session_previous_idx on core.session (previous_hash) where previous_hash is not null;

grant update (last_seen_at, rotated_at, token_hash, previous_hash, previous_until, pinned)
  on core.session to legallabs_definer;
create policy definer_touch on core.session for update to legallabs_definer
  using (true) with check (true);

drop function core.resolve_session(bytea);
create function core.resolve_session(token_hash bytea, idle interval default interval '1 hour',
                                     touch boolean default true)
returns table (session_id uuid, user_id uuid, workspace_id uuid, mfa_at timestamptz,
               stale boolean)
language plpgsql volatile security definer set search_path = '' as $$
#variable_conflict use_column
declare
  found_id uuid;
begin
  select s.id into found_id
    from core.session s join core."user" u on u.workspace_id = s.workspace_id and u.id = s.user_id
   where (s.token_hash = resolve_session.token_hash
          or (s.previous_hash = resolve_session.token_hash and s.previous_until > now()))
     and s.revoked_at is null
     and s.expires_at > now()
     and u.status = 'active'
     and (u.kind <> 'guest' or core.guest_live(u.id))
     and (u.kind = 'guest' or s.last_seen_at > now() - resolve_session.idle);
  if found_id is null then
    return;
  end if;
  -- Written at most once a minute, so reading stays cheap.
  -- Background requests of an open tab don't count as use.
  if touch then
    update core.session s set last_seen_at = now()
     where s.id = found_id and s.last_seen_at < now() - interval '1 minute';
  end if;
  -- The new token has arrived, so the old one has only moments left.
  update core.session s set previous_until = now() + interval '30 seconds'
   where s.id = found_id and s.token_hash = resolve_session.token_hash
     and s.previous_until > now() + interval '30 seconds';
  return query
    select s.id, s.user_id, s.workspace_id, s.mfa_at,
           not s.pinned and s.token_hash = resolve_session.token_hash
             and s.rotated_at < now() - interval '1 hour'
      from core.session s where s.id = found_id;
end
$$;
alter function core.resolve_session(bytea, interval, boolean) owner to legallabs_definer;
revoke execute on function core.resolve_session(bytea, interval, boolean) from public;
grant execute on function core.resolve_session(bytea, interval, boolean) to legallabs_app;

-- Swaps a session's token, once an hour at most; false when another request got there first.
create function core.rotate_session(old_hash bytea, new_hash bytea) returns boolean
language sql volatile security definer set search_path = '' as $$
  with moved as (
    update core.session s
       set token_hash = new_hash, previous_hash = old_hash,
           previous_until = now() + interval '10 minutes', rotated_at = now()
     where s.token_hash = old_hash and not s.pinned and s.revoked_at is null
       and s.expires_at > now() and s.rotated_at < now() - interval '1 hour'
    returning 1)
  select exists (select 1 from moved)
$$;
alter function core.rotate_session(bytea, bytea) owner to legallabs_definer;
revoke execute on function core.rotate_session(bytea, bytea) from public;
grant execute on function core.rotate_session(bytea, bytea) to legallabs_app;

-- Built-in review table templates are written only by the seed function.
alter policy rt_template_update on work.rt_template
  using (core.in_tenant(workspace_id) and library.is_member() and not builtin
         and (owner_id = core.current_user_id()
              or core.has_access('template', id, 'edit')
              or (core.has_permission('library.manage')
                  and status in ('pending_approval', 'published'))));

create function core.pin_session(hash bytea) returns void
language sql volatile security definer set search_path = '' as $$
  update core.session s set pinned = true
   where s.token_hash = hash or (s.previous_hash = hash and s.previous_until > now())
$$;
alter function core.pin_session(bytea) owner to legallabs_definer;
revoke execute on function core.pin_session(bytea) from public;
grant execute on function core.pin_session(bytea) to legallabs_app;
