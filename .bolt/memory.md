# Project memory

## Product intent & audience

- App includes a daily reminders feature (scheduled push notifications), targeting individual users who expect reminders at a fixed local time regardless of device/server timezone.

## Brand personality & voice

- Concise, structured communication style preferred (user asks for short, numbered replies).

## Visual design & UX direction

- Reminder settings UI writes to `user_settings`; frontend syncs the device IANA timezone (`Intl.DateTimeFormat().resolvedOptions().timeZone`) on session load and on settings save (only updating when it differs).

## Decisions, constraints & rationale

- Timezone handling is per-user, stored in a nullable `timezone` text column on `user_settings` (IANA names); UTC is the fallback when null.
- Reminder scheduling logic lives in the `send-daily-reminders` edge function: it compares `reminder_time` against the user's local current time and uses the user's local date for `reminder_sent_log` entries.
- Migration added for the new column; edge function deployed and build verified.
- Explicit off-limits areas (per user): `sw.ts`, i18n, VAPID keys, and push subscription code — do not modify these when touching reminder flows.
- Reminder settings saves require a session; frontend only syncs timezone when authenticated.
- Security note: VAPID/push credentials are referenced by the notification system; never store or echo actual keys/tokens in code or memory.

## Open questions & assumptions

- Assumes browser IANA timezone accurately reflects the user's desired reminder timezone (no manual timezone picker exists yet).
- Assumes users traveling across timezones want the device timezone to follow automatically.