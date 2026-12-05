# Payment marks: sources, terms, what to confirm

These are only the methods green° really accepts: card (Visa, Mastercard) plus Apple Pay and Google Pay, all through Yoco, then SnapScan and EFT. No Amex, because Yoco lists it but we haven't confirmed it's on for this account.

All tiles are 28px high in the file and shown at 24px: a white ground, a 1px ink outline and a 4px radius. Apple's own mark has this shape, so the others match it.

| File | Source | Terms | Confirm |
|---|---|---|---|
| `visa.svg` | The Visa wordmark path from Yoco's design resources (developer.yoco.com/docs/design-resources). Recoloured from Visa Blue to black and placed in our tile. Proportions unchanged. | Visa brand standards allow a one-colour mark in Visa Blue, black or white, and never any other colour. Don't stretch it, and don't put it on a busy ground. | Fine as drawn. `visa-official.svg` (Yoco, Visa Blue) is the safe fallback. |
| `mastercard.svg` | The solid (one-colour) Mastercard brand mark. Path from Simple Icons 16.39.0 (CC0). | **Risk.** At checkout, Mastercard asks for the **full-colour** mark. Solid/greyscale is meant for "technical limitations", or a page where every payment mark is one-colour (that's our case, but it's not clearly allowed). | Ask Yoco support whether a monochrome strip is OK. If not, use `mastercard-official.svg` (Yoco, full colour). |
| `applepay.svg` | Yoco's copy of Apple's official Apple Pay mark, **unmodified**. Black on white is one of Apple's own versions. | Apple Pay Marketing Guidelines (developer.apple.com/apple-pay/marketing): use Apple's artwork only, never redraw or recolour it, keep the clear space, and don't make it smaller than other marks. | Before launch, download it fresh from Apple's page. |
| `googlepay.svg` | The "G Pay" wordmark in one colour. Path from Simple Icons 16.39.0 (CC0). | **Risk.** Google's acceptance mark is the full-colour G in a bordered tile, and its brand guidelines don't invite recolouring. | Check the Google Pay brand guidelines (developers.google.com/pay/api/web/guides/brand-guidelines), or ask Yoco. Otherwise use `googlepay-official.svg` (Yoco, full colour). |
| `snapscan.svg` | **Not SnapScan's logo.** A neutral text tile in the system font. | We don't redraw a logo we haven't been given. | **Anne asks SnapScan for merchant acceptance artwork** (they supply it to merchants), plus written OK to use it on the website. Then swap it in. |
| `eft.svg` | Our own bank-transfer tile: a generic bank glyph and "EFT". No bank's brand, and never Standard Bank's. | Ours, free. | None. |

- **Simple Icons** (simpleicons.org) is CC0 for the SVG data only. Its DISCLAIMER says the trademarks still belong to the brands, and we must follow each brand's own guidelines.
- **Yoco's design resources page** offers Yoco, Visa, Mastercard, Amex, Apple Pay and Google Pay for merchants to use on their sites. That's our strongest permission basis, because Yoco is the acquirer.
- **Rules for every mark:** not clickable, equal height, never larger than our own brand, and no "verified"/"secured by Visa" claims. The lock line stays generic.
- **My recommendation:** ship mono Visa, Apple Pay (official), SnapScan (once supplied) and EFT. Keep Mastercard and Google Pay mono only if Yoco says yes. Otherwise use their official colour tiles at the same 24px height: two small colour marks in an otherwise ink strip, still calm.
