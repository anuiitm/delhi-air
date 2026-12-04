# Contributing

Run `npm test` and `npm run build` before opening a pull request. Keep tests independent of real Home Assistant credentials and never issue physical device commands from automated tests.

For compatibility reports, include Home Assistant version, purifier model, integration name and which entity domains are exposed. Redact tokens, private addresses, household readings and account identifiers.

Runtime code lives in `src/`. `home-assistant.mjs` handles the transport and entity adapter, `connect.mjs` handles onboarding, and `app.js` renders the dashboard. The static build copies `src/` into `dist/`; generated output is not committed.

Preserve direct browser-to-Home-Assistant connections, explicit entity selection, per-tab credentials and confirmation from reported state. New device adapters need representative mocked tests.
