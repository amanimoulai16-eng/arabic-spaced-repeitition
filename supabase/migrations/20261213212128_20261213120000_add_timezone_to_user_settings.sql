/*
# Add timezone column to user_settings

1. Modified Tables
- `user_settings`: adds a nullable `timezone` text column holding the user's IANA timezone name (e.g. "Africa/Casablanca"), used so daily reminders fire at the user's local time.

2. Security
- No policy or grant changes: the column inherits the table's existing RLS, and SELECT/UPDATE privileges are table-wide, so no new grants are needed.
*/

ALTER TABLE user_settings ADD COLUMN IF NOT EXISTS timezone text;
