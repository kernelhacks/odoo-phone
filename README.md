# Phone Webphone

This module embeds a SIP/WebRTC softphone directly inside Odoo. Every internal user can receive a dedicated SIP extension that is registered through the browser using `sip.js`.

## Features

- Manage SIP/WebRTC credentials per user inside Odoo.
- Enforce one-to-one mapping between users and SIP extensions.
- Provide a backend client action that loads a softphone UI in the Odoo web client.
- Floating softphone accessible from every backend screen via the systray phone icon.
- The softphone (by its title bar) and the notice of an incoming call can be dragged anywhere in the window. Each browser remembers where they were left.
- An incoming call shows the contact with that phone number, or the colleague with that extension, and a click on the name opens it.
- Calls ring as soon as Odoo is open, without opening the softphone first, and the phone reconnects by itself when it loses the PBX, also during a call.
- Call history: who called or was called, the contact it belongs to, when, how long and how it went (answered, missed, declined, answered by a colleague, no answer, busy or failed). The latest calls are in the softphone, with a button to call back, and all of them under *Phone -> Call History*.
- Click-to-call button next to every phone field when viewing CRM, Contacts, etc.
- Support WebSocket, STUN and TURN configuration for WebRTC connectivity.
- Bundles `sip.js` locally so no external CDN is required.

## Setup

1. Install the module in your Odoo instance.
2. As a member of **Phone Manager**, create a SIP Account for each user under *Phone -> Configuration -> SIP Accounts*.
3. Make sure the WebSocket endpoint exposed by your PBX or SBC is reachable from the users' browsers.
4. Optionally define STUN/TURN services to suit your network topology.
5. Users can open *Phone -> Webphone* or click the floating phone icon to display the softphone panel.
6. Any phone field now exposes a *Webphone* button that instructs the softphone to dial that number.

## Notes

- Credentials are stored in plaintext to allow the web client to authenticate. Keep access restricted to trusted administrators and consider deploying at-rest encryption if required.
- The default STUN server (`stun.l.google.com:19302`) is used when no ICE servers are defined.
- Users have to open Odoo through HTTPS and allow the browser to use the microphone. Without HTTPS the browser gives no access to it, so the phone does not connect to the PBX and says why.
- The phone works in one browser tab at a time: the first one opened or, from then on, the last one where it was used. The other tabs show who is calling.
- The history holds the calls that go through the Odoo webphone. Those that come in while the user has no Odoo tab open, or that go through a desk phone, are only in the records of the PBX.
- Each user sees their own calls and a **Phone Manager** sees and can delete everybody's. Nobody can edit them.
- If Odoo does not answer when a call ends, the browser keeps the call and adds it to the history later.
- To use the same extension in several places at once (another computer, a desk phone), the PBX must allow that many registrations for it.
- If the PBX refuses the password, the phone waits between 5 and 10 minutes before trying again, because many PBXs block the address that insists. After correcting a password in Odoo, the user has to reload the page.
- Chrome mutes the ringtone until the user clicks on the page for the first time after loading it, although the incoming call is shown. The `AutoplayAllowlist` policy avoids it.
- Chrome can also put to sleep the tabs that go unused for a long time, and a sleeping tab receives no calls. To avoid it, add Odoo to *Settings -> Performance -> Always keep these sites active*.

### Disclaimer
This module was made entirely with AI; no verification of the code was used at all. Use it at your own risk.

<img width="1927" height="881" alt="image" src="https://github.com/user-attachments/assets/9b236876-768e-407b-a4f2-c377a2f6f104" />
<img width="1925" height="884" alt="image" src="https://github.com/user-attachments/assets/984cda92-1fec-4df0-bac4-caddcc4fead9" />
<img width="1921" height="887" alt="image" src="https://github.com/user-attachments/assets/e778858a-943f-4955-b5a9-daeb9b008df2" />
<img width="1925" height="884" alt="image" src="https://github.com/user-attachments/assets/3297e5d7-0388-40e9-9624-065a2b9aae7b" />
<img width="1925" height="884" alt="image" src="https://github.com/user-attachments/assets/da6526b2-2001-42ec-8f83-9d930ab76690" />



