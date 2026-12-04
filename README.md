# Delhi Air

**Your air, at a glance.** An independent, open-source dashboard for a purifier connected to your own Home Assistant.

Delhi Air started as a small dashboard for a Xiaomi Air Purifier 4 Compact in Delhi. This public beta makes the connection configurable, so other Home Assistant users can select their own sensors and controls.

[Open the public beta](https://delhi-air-anuiitm.umberearth2.chatgpt.site) · [Source on GitHub](https://github.com/anuiitm/delhi-air)

## What it does

- Shows live PM2.5 and a PM2.5 sub-index using India's CPCB AQI scale.
- Plots 1-hour, 6-hour, 24-hour and 7-day history, including offline gaps.
- Provides an On/Off power toggle, modes and fan speed where supported. The toggle reflects the reported device state and supports keyboard control.
- Displays optional filter percentage, days remaining and hours used.
- Confirms controls against reported device state; a successful API request alone is not shown as a confirmed change.
- Connects from your browser directly to your Home Assistant. No shared backend, hosted token database or Delhi Air account.

## Requirements and compatibility

1. A working Home Assistant instance with your purifier already integrated.
2. A PM2.5 `sensor` reporting `µg/m³`, `μg/m³`, `ug/m3` or `mg/m³`.
3. For the hosted app, an **HTTPS** Home Assistant URL reachable from your browser, with a valid certificate and WebSocket access. Home Assistant Cloud remote access is one option. The app does not create remote access for you.
4. Home Assistant Recorder/history enabled if you want historical charts.

Optional controls can be selected independently:

| Feature | Supported Home Assistant entity |
| --- | --- |
| Power | `switch` or `fan` |
| Mode | `select`, or `fan` with preset modes |
| Speed | `number`, or `fan` with percentage support |
| Filter remaining | `sensor` in percent |
| Filter days / hours | `sensor` in days / hours |

Select entities belonging to the same purifier. Other brands can work when their integrations expose these capabilities, but universal compatibility has not been verified. This is not a direct Xiaomi-account integration. Readings in another AQI standard are not valid replacements for a PM2.5 concentration sensor.

## Connect

1. Open Delhi Air and enter your Home Assistant origin, such as `https://your-home.ui.nabu.casa`.
2. Select **Sign in with Home Assistant** and authorize on your own instance.
3. Choose the PM2.5 sensor and any optional controls, then select **Open my dashboard**.

Tokens remain in this tab's memory. Refreshing or closing the tab requires signing in again. **Disconnect** also attempts to revoke the session in Home Assistant. If your instance is unreachable, remove the grant from your Home Assistant profile's security settings.

Home Assistant's authorization is governed by the signed-in user's permissions; it is not a purifier-only OAuth scope. The dashboard itself restricts its controls to the entities you select. Use an appropriate Home Assistant account and authorize only instances you control.

## Run locally

Node.js 20 or newer is required for the development commands. There are no npm dependencies to install.

```sh
git clone https://github.com/anuiitm/delhi-air.git
cd delhi-air
npm start
```

Open `http://127.0.0.1:3120`. This local version also permits an HTTP Home Assistant origin on your own network. The development server binds only to loopback. A public HTTPS page cannot connect to an insecure HTTP/WebSocket instance; run locally or use an existing secure remote-access setup.

## Test and build

```sh
npm test
npm run build
```

`dist/` is a standalone static website. Deploy it to an HTTPS static host. Relative assets support hosting at the domain root or under a path. Keep `index.html` available at the URL used to begin Home Assistant sign-in; that same URL receives the authorization callback. No server environment variables or secrets are needed.

The included GitHub Actions workflow runs tests and builds the app. It does not automatically deploy forks or modify their Home Assistant instances. `.openai/hosting.json` identifies the original project's Sites deployment; remove it before registering a separate Sites project.

## Privacy and security

- No Home Assistant addresses, credentials, entity IDs or readings are bundled in the project.
- Sign-in uses Home Assistant's authorization-code flow with random state and a PKCE challenge. State expires after 10 minutes and is consumed once.
- Tokens are held in memory, not local storage, session storage, cookies or a hosted database. Temporary authorization state and its verifier use session storage until the callback completes.
- Chart preferences use local storage. No analytics or advertising scripts are included.
- Disconnect closes the socket and attempts revocation. Closing a tab forgets its tokens but may leave a grant in Home Assistant.
- The hosting provider handles ordinary requests for the static page and may retain normal access logs, including the authorization callback URL. The authorization code is single-use, the callback is immediately removed from browser history, and the site sends no referrers.
- Reconnects may retry reads. Device commands are never automatically replayed after connection loss.

## AQI and history notes

The gauge is a **PM2.5 sub-index**, not a full multi-pollutant AQI. Official CPCB AQI uses 24-hour averages; “AQI now” is an indicator calculated from the current measurement. Averages are weighted by the duration each reading was reported. Missing history is not replaced with sample data. Sensor readings may be stale when a purifier is off or disconnected. Fan percentage zero may turn a fan off; number-based device levels follow the selected entity's own range.

## Public beta status

The connection adapter and control flows have automated coverage, including separate visitor state, failed writes, unavailable sensors, unit conversion and connection loss. Browser OAuth and device behavior should still be verified against each supported integration before relying on this for unattended operation. No automatic control or scheduling is included.

See [CONTRIBUTING.md](CONTRIBUTING.md) for development and [SECURITY.md](SECURITY.md) for security reporting.

## API references

[Home Assistant authentication](https://developers.home-assistant.io/docs/auth_api/), [WebSocket API](https://developers.home-assistant.io/docs/api/websocket/), [frontend history protocol](https://github.com/home-assistant/frontend/blob/dev/src/data/history.ts), [CPCB National AQI report](https://cpcb.nic.in/uploads/Projects/AirQuality/National_Air_Quality_Index.pdf).

MIT licensed. Independent community project; not affiliated with Home Assistant or Xiaomi.
