/**
 * The choice about analytics cookies. Google's tag can store nothing until a command permits it
 * (https://developers.google.com/tag-platform/security/guides/consent). The country of the visitor comes from
 * Cloudflare's /cdn-cgi/trace. Outside the regions, the storage for analytics is permitted immediately. In the regions,
 * or without a country, the banner asks. The storage for ads stays off for all visitors.
 *
 * The choice is in the cookie `ctxpipe_consent`. https://www.ctxpipe.ai reads and writes the same cookie, so one choice
 * holds on both sites. Change its name, values or attributes only together with that site.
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

type Choice = "granted" | "denied"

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
  const start = () => {
    gtag("js", new Date());
    gtag("config", "${analyticsId}");
    const tag = document.createElement("script");
    tag.async = true;
    tag.src = "https://www.googletagmanager.com/gtag/js?id=${analyticsId}";
    document.head.append(tag);
  };
  const choice = ${storedChoice}.exec(document.cookie)?.[1];
  if (choice) {
    gtag("consent", "update", { analytics_storage: choice });
    start();
  } else {
    window.analyticsAsk = (async () => {
      let ask = true;
      try {
        const trace = await fetch("/cdn-cgi/trace", { signal: AbortSignal.timeout(3000) });
        // Cloudflare writes XX for an unknown country, and T1 for the Tor network.
        const country = trace.ok && /^loc=(?!XX)([A-Z]{2})$/m.exec(await trace.text())?.[1];
        ask = !country || ${JSON.stringify(consentRegions)}.includes(country);
      } catch {}
      if (!ask) gtag("consent", "update", { analytics_storage: "granted" });
      start();
      return ask;
    })();
  }
}`

type TagWindow = Window & {
  gtag?: (...command: unknown[]) => void
  analyticsAsk?: Promise<boolean>
}

/** Tells the tag. On "denied" the tag keeps the cookies that it set before, so this function removes them. */
function applyChoice(choice: Choice) {
  ;(window as TagWindow).gtag?.("consent", "update", {
    analytics_storage: choice,
  })
  if (choice === "granted") return
  const host = location.hostname.split(".")
  for (const cookie of document.cookie.split("; ")) {
    const name = cookie.split("=")[0]
    if (!/^_ga(_|$)/.test(name)) continue
    // The tag sets them on the widest domain that the browser permits.
    const domains = [
      "",
      ...host.map((_, i) => `; domain=${host.slice(i).join(".")}`),
    ]
    for (const domain of domains)
      document.cookie = `${name}=; max-age=0; path=/${domain}`
  }
}

/** "none": this visitor gets no banner and no link. "closed": only the link. "open": the banner and the link. */
export type ConsentState = "none" | "closed" | "open"

/** The state of the banner on page load. */
export async function startConsent(): Promise<ConsentState> {
  const { gtag, analyticsAsk } = window as TagWindow
  if (!gtag) return "none"
  if (storedChoice.test(document.cookie)) return "closed"
  if (!(await analyticsAsk)) return "none"
  applyChoice("denied") // Removes the cookies of a visit from before the banner.
  return "open"
}

/** Keeps the choice for 12 months, on all of ctxpipe.ai. On another host, it is for that host only. */
export function chooseConsent(choice: Choice) {
  const domain = location.hostname.endsWith(".ctxpipe.ai")
    ? "; domain=.ctxpipe.ai"
    : ""
  document.cookie = `ctxpipe_consent=${choice}; path=/; max-age=31536000; samesite=lax; secure${domain}`
  applyChoice(choice)
}
