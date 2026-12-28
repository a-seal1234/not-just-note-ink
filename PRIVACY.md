# Privacy Policy

Ink Studio is designed to work locally on your device. **Ink Studio does not collect, store, or transmit personal data, usage analytics, telemetry, or artwork contents to the developer or any third-party analytics service.**

## Local Data

All data created or managed by Ink Studio stays on your computer, including:

- Native project files (`.ink`) and exported artwork
- Application settings, custom shortcuts, brush presets, and workspace layouts
- Temporary LZ4-compressed scratch disk files and write-ahead log (WAL) crash recovery data
- Copies of the font files you add to Ink Studio, kept until you remove them. They are not shared in collaboration sessions
- Copies of the sound files used in animations, kept for crash recovery and removed after 30 days without use

No user account or registration is required to use Ink Studio.

## Network Access

Ink Studio operates offline by default and only initiates network connections in the following cases:

| Feature | Destination | Purpose | When It Runs |
| --- | --- | --- | --- |
| **Update Check** | `github.com/praisesora/inkstudio` (`releases/latest/download/latest.json`) | Checks for newer releases and downloads signed update packages if you choose to update | Automatic check / manual update |
| **LAN Collaboration** | Local network (`localhost` / LAN IP) | Hosts or joins a local WebSocket drawing session directly between peers | Only when explicitly started by the user |
| **Public Collaboration Tunnel** | `trycloudflare.com` (Cloudflare) | Exposes your local collaboration session via a temporary invite link for remote peers | Only when explicitly enabled by the user |
| **Quick P2P Room Signaling** | Public MQTT brokers `broker.emqx.io`, `broker.hivemq.com`, `test.mosquitto.org` (or a signaling server you set in `Settings`) | Exchanges WebRTC connection offers, which include your local and public IP addresses, so peers can connect directly. No drawing data passes through them | Only while hosting or joining a Quick P2P room |
| **Quick P2P Connectivity Check** | STUN servers `stun.l.google.com`, `stun1.l.google.com`, `stun.cloudflare.com` (plus a TURN server, if you set one) | Discovers your public address so peers behind NAT can reach each other | Only while hosting or joining a Quick P2P room |
| **Cloudflare Tunnel Binary Download** | `github.com/cloudflare/cloudflared` | Downloads an official, SHA-256-verified `cloudflared` binary if it is not already installed | Only when explicitly confirmed by the user |

### Third-Party Services

- **GitHub**: Checking for updates or downloading releases and `cloudflared` involves standard HTTP requests to GitHub, subject to the [GitHub Privacy Statement](https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement).
- **Public MQTT brokers and STUN servers**: Quick P2P rooms use free public services run by EMQX, HiveMQ, the Eclipse Mosquitto project, Google and Cloudflare, subject to their own policies. Anyone connected to the same public broker can see the connection offers, so they are treated as public: the room secret itself is never sent there, and guests prove it to the host only over the encrypted peer connection.
- **Cloudflare**: If you opt in to public collaboration links, encrypted session traffic is routed through Cloudflare Quick Tunnels (`trycloudflare.com`), subject to the [Cloudflare Privacy Policy](https://www.cloudflare.com/privacypolicy/). Ink Studio does not operate any relay servers and never receives your session traffic or drawings.

## Data Sharing & Tracking

- No telemetry or usage tracking
- No advertising or third-party trackers
- No automatic crash-report uploads
- No background data collection

## Changes & Contact

Because Ink Studio is open-source software under the [GNU General Public License v3.0](./LICENSE), all network behavior can be audited directly in the [source repository](https://github.com/praisesora/inkstudio).

If you have questions or privacy concerns, please open an issue on [GitHub Issues](https://github.com/praisesora/inkstudio/issues).
