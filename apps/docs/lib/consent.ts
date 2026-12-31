/**
 * The choice about analytics cookies. Google's tag can store nothing until a command permits it
 * (https://developers.google.com/tag-platform/security/guides/consent). The country of the visitor comes from
 * Cloudflare's /cdn-cgi/trace. Outside the regions, the storage for analytics is permitted immediately. In the regions,
 * or without a country, the banner asks. The storage for ads stays off for all visitors.
 *
 * The choice is in the cookie `ctxpipe_consent`. https://www.ctxpipe.ai reads and writes the same cookie, so one choice
 * holds on both sites. The cookie, the regions and the words of the banner must be the same on both sites.
 */

/** The tag of https://www.ctxpipe.ai, so that one property counts a visit to the site and the docs. */
const analyticsId = "G-7L6J2CV5QX"

/** The EU with its outermost regions and Åland, the rest of the EEA, the United Kingdom and Switzerland (ISO 3166-1). */
export const consentRegions = [
  ..."AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE".split(
    " ",
  ),
  ..."AX GF GP MF MQ RE YT".split(" "),
  ..."IS LI NO".split(" "),
  "GB",
  "CH",
]

export type Choice = "granted" | "denied"

const storedChoice = /(?:^|; )ctxpipe_consent=(granted|denied)(?=;|$)/

/**
 * The inline script of each page. It loads the tag only on the public docs: a local build, a preview, or a copy of the
 * docs sends nothing. The consent commands come before `config`, because `config` sets the cookies. `analyticsAsk`
 * tells the banner if it must ask.
 */
export const tagScript = (
  origin: string,
) => `if (location.origin === "${origin}") {
  window.dataLayer = window.dataLayer || [];
  window.gtag = function () { dataLayer.push(arguments); };
  gtag("consent", "default", { ad_storage: "denied", analytics_storage: "denied" });
  const stored = () => ${storedChoice}.exec(document.cookie)?.[1];
  const start = (choice) => {
    if (choice) gtag("consent", "update", { analytics_storage: choice });
    gtag("js", new Date());
    gtag("config", "${analyticsId}");
    const tag = document.createElement("script");
    tag.async = true;
    tag.src = "https://www.googletagmanager.com/gtag/js?id=${analyticsId}";
    document.head.append(tag);
  };
  if (stored()) start(stored());
  else {
    window.analyticsAsk = (async () => {
      let ask = true;
      try {
        const trace = await fetch("/cdn-cgi/trace", { signal: AbortSignal.timeout(3000) });
        // Cloudflare writes XX for an unknown country, and T1 for the Tor network.
        const country = trace.ok && /^loc=(?!XX)([A-Z]{2})$/m.exec(await trace.text())?.[1];
        ask = !country || ${JSON.stringify(consentRegions)}.includes(country);
      } catch {}
      // The visitor can choose on the website during the request.
      start(stored() ?? (ask ? undefined : "granted"));
      return ask;
    })();
  }
}`

type TagWindow = Window & {
  gtag?: (
    command: "consent",
    action: "update",
    state: { analytics_storage: Choice },
  ) => void
  analyticsAsk?: Promise<boolean>
}

/** The tag sets its cookies on ctxpipe.ai, and keeps them when the storage goes off. */
function removeAnalyticsCookies() {
  for (const cookie of document.cookie.split("; ")) {
    const name = cookie.split("=")[0]
    if (/^_ga(_|$)/.test(name))
      document.cookie = `${name}=; max-age=0; path=/; domain=ctxpipe.ai`
  }
}

function applyChoice(choice: Choice) {
  ;(window as TagWindow).gtag?.("consent", "update", {
    analytics_storage: choice,
  })
  if (choice === "denied") removeAnalyticsCookies()
}

/** "none": this visitor gets no banner and no link. "closed": only the link. "open": the banner and the link. */
export type ConsentState = "none" | "closed" | "open"

/** Gives a stored choice to the tag, because the visitor can change it on the website. Returns the state of the banner. */
export async function syncConsent(): Promise<ConsentState> {
  const { gtag, analyticsAsk } = window as TagWindow
  if (!gtag) return "none"
  // A page that started with a choice did not read the country. If that choice is gone, the banner asks.
  const ask = (await analyticsAsk) ?? true
  const choice = storedChoice.exec(document.cookie)?.[1] as Choice | undefined
  if (choice) {
    applyChoice(choice)
    return "closed"
  }
  if (!ask) return "none"
  applyChoice("denied") // Without a choice, no earlier permission or cookie stays.
  return "open"
}

/** Keeps the choice for 12 months, on all of ctxpipe.ai. Only the public docs have the banner, so no other host does this. */
export function chooseConsent(choice: Choice) {
  document.cookie = `ctxpipe_consent=${choice}; path=/; max-age=31536000; samesite=lax; secure; domain=.ctxpipe.ai`
  applyChoice(choice)
}
