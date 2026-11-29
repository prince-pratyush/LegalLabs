# Sessions and the address list (F-139 to F-141)

Found by a separate review before merge, and fixed:

| ID    | Severity | Finding                                                                                                    | Status                                                                                                  |
| ----- | -------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| F-139 | High     | An open tab's reconnecting streams counted as use, so an unattended machine never idled out                | Fixed: streams and notification reads don't count, and a stream ends with an idle session               |
| F-140 | High     | The new settings were documented in `.env`, which the app never reads, so the address list was not applied | Fixed: documented for `app.env`; the list in force is logged at start                                   |
| F-141 | Medium   | The token was swapped before a slow request answered, which could sign the person out                      | Fixed: swapped as the answer leaves; the old token lasts until the new one is used, ten minutes at most |

Accepted:

- Other requests an open page makes on a timer still count as use.
- The idle limit is 60 minutes within 12 hours, not the 12 hours and 7 days of 06-security.
- The address list is enforced by the API only, not the proxy, and there is no egress restriction.
