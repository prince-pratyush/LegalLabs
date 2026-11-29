-- Review-table templates every workspace starts with (RVT-009). Like the workflow catalogue
-- they are owned by no one, published, and written only by the server's worker role.
alter table work.rt_template alter column owner_id drop not null;
alter table work.rt_template
  add column builtin_key text check (char_length(builtin_key) between 1 and 60),
  add constraint rt_template_builtin_owner check (builtin = (owner_id is null)),
  add constraint rt_template_builtin_key check (builtin = (builtin_key is not null));
create unique index rt_template_builtin on work.rt_template (workspace_id, builtin_key)
  where builtin;

grant insert, update (name, description, instructions, categories, columns, updated_at)
  on work.rt_template to legallabs_definer;
create policy definer_builtin on work.rt_template for all to legallabs_definer
  using (builtin) with check (builtin);

create function work.seed_rt_templates(p_workspace uuid, p_items jsonb) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  changed integer;
begin
  insert into work.rt_template as t
    (workspace_id, owner_id, name, description, instructions, categories, columns, status,
     builtin, builtin_key)
  select p_workspace, null, i ->> 'name', i ->> 'description', i ->> 'instructions',
         array(select jsonb_array_elements_text(i -> 'categories')), i -> 'columns',
         'published', true, i ->> 'key'
    from jsonb_array_elements(p_items) i
  on conflict (workspace_id, builtin_key) where builtin do update
     set name = excluded.name, description = excluded.description,
         instructions = excluded.instructions, categories = excluded.categories,
         columns = excluded.columns, updated_at = now()
   where (t.name, t.description, t.instructions, t.categories, t.columns) is distinct from
         (excluded.name, excluded.description, excluded.instructions, excluded.categories,
          excluded.columns);
  get diagnostics changed = row_count;
  return changed;
end
$$;
alter function work.seed_rt_templates(uuid, jsonb) owner to legallabs_definer;
revoke execute on function work.seed_rt_templates(uuid, jsonb) from public;
grant execute on function work.seed_rt_templates(uuid, jsonb) to legallabs_worker;
