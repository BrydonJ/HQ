# HQ relay

The small server your phone and HQ meet at. You run your own copy in your own Cloudflare account,
on the free plan: nobody else hosts anything for you, and you need no VPN or open ports.

It only passes messages along. HQ and the phone encrypt everything end to end, so the relay
cannot read them.

## Make yours

In HQ, open **Settings > Phone** and press **Make my relay**, or use this button:

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/BrydonJ/HQ/tree/main/relay)

Sign in or sign up to Cloudflare (free, no card), connect GitHub when it asks, and press
**Deploy**. Then open your relay's address: its page shows the address to paste into HQ.

## For developers

```
npm install
npm test        # the relay's own tests, and HQ's phone link end to end through it
npx wrangler dev
```

`src/index.js` describes the frames. It uses one Durable Object per HQ with the WebSocket
Hibernation API, which keeps it within the free plan.
