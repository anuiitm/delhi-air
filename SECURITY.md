# Security

Please do not post tokens, private Home Assistant URLs, entity dumps or household readings in public issues.

For a suspected vulnerability, use GitHub's **Report a vulnerability** option under the repository's Security tab when available. Otherwise open a minimal issue requesting a private contact, without exploit details or private data.

This app runs entirely in the browser. Home Assistant remains the authorization boundary. It has no hosted account or device-token database. Review the README's privacy section before connecting.

To revoke access, disconnect in the app or remove its refresh-token grant from your Home Assistant profile. Never publish a long-lived Home Assistant token in this repository.
