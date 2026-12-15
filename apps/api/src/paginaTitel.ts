import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import zlib from "node:zlib";
import { config } from "./config.js";

/**
 * De titel van een webpagina, als voorstel voor de naam van een vakantie-idee.
 *
 * Dit is de enige plek waar de api een adres ophaalt dat de gebruiker zelf
 * intypt. Daarom:
 *
 * 1. Alleen publieke adressen. De api draait in het cluster; een link naar
 *    127.0.0.1, 10.x of een ander intern adres zou hem anders binnen het eigen
 *    netwerk laten rondkijken. De controle zit in de DNS-lookup van de
 *    verbinding zelf, dus ook een omleiding of een naam die naar een intern
 *    adres wijst komt er niet doorheen.
 * 2. Alleen de kop van de pagina: lezen stopt bij `</head>` of na 1 MB, en na
 *    een paar seconden geeft de api het op.
 * 3. Er gaat niets mee behalve het adres zelf: geen cookies, geen gegevens uit
 *    de app.
 * 4. Mislukt er iets, dan is er gewoon geen voorstel (null). De gebruiker kan
 *    altijd zelf een naam typen.
 */

const MAX_BYTES = 1024 * 1024;
const MAX_OMLEIDINGEN = 5;
const MAX_TITEL = 160;
const CACHE_GROOTTE = 200;

const USER_AGENT = "Mozilla/5.0 (compatible; depart/1.0; link preview)";

const VERBODEN = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  VERBODEN.addSubnet(net, prefix, "ipv4");
}
for (const [net, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
  ["64:ff9b::", 96],
  ["2001:db8::", 32],
] as const) {
  VERBODEN.addSubnet(net, prefix, "ipv6");
}

/** Is dit een adres binnen een eigen of speciaal netwerk? */
export function isInternAdres(adres: string): boolean {
  const familie = isIP(adres);
  if (familie === 4) return VERBODEN.check(adres, "ipv4");
  if (familie === 6) {
    // ::ffff:10.0.0.1 is gewoon 10.0.0.1 in een IPv6-jasje.
    const ingepakt = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(adres);
    if (ingepakt) return VERBODEN.check(ingepakt[1]!, "ipv4");
    return VERBODEN.check(adres, "ipv6");
  }
  return true;
}

class GeenPubliekAdres extends Error {
  readonly code = "EINTERN";
  constructor() {
    super("geen publiek adres");
  }
}

/**
 * DNS-lookup voor de verbinding die alleen publieke adressen doorgeeft. Omdat
 * http(s) met precies dit adres verbindt, kan een naam niet tussen controle en
 * verbinding nog naar een ander adres gaan wijzen.
 */
function publiekeLookup(
  hostname: string,
  options: { family?: number | string; all?: boolean },
  callback: (error: NodeJS.ErrnoException | null, adres: string | LookupAddress[], familie?: number) => void,
): void {
  const familie = options.family === "IPv4" ? 4 : options.family === "IPv6" ? 6 : Number(options.family ?? 0);
  dnsLookup(hostname, { family: familie as 0 | 4 | 6, all: true }, (error, adressen) => {
    if (error) return callback(error, "");
    const publiek = adressen.filter((a) => !isInternAdres(a.address));
    if (publiek.length === 0) return callback(new GeenPubliekAdres(), "");
    if (options.all) return callback(null, publiek);
    callback(null, publiek[0]!.address, publiek[0]!.family);
  });
}

interface Antwoord {
  status: number;
  headers: IncomingMessage["headers"];
  html: string | null;
}

/** Eén verzoek, zonder omleidingen te volgen. Leest hoogstens de kop. */
function haalOp(url: URL, signaal: AbortSignal): Promise<Antwoord> {
  return new Promise((resolve, reject) => {
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (isIP(host) !== 0 && isInternAdres(host)) {
      reject(new GeenPubliekAdres());
      return;
    }
    const module = url.protocol === "https:" ? https : http;
    const verzoek = module.get(
      url,
      {
        lookup: publiekeLookup as never,
        signal: signaal,
        headers: {
          "User-Agent": USER_AGENT,
          Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5",
          "Accept-Language": "nl,en;q=0.8",
          "Accept-Encoding": "gzip, deflate, br",
        },
      },
      (response) => {
        const status = response.statusCode ?? 0;
        const soort = String(response.headers["content-type"] ?? "text/html").toLowerCase();
        if (status < 200 || status >= 300 || !/html|xml/.test(soort)) {
          response.resume();
          verzoek.destroy();
          resolve({ status, headers: response.headers, html: null });
          return;
        }

        const codering = String(response.headers["content-encoding"] ?? "").toLowerCase();
        const stroom =
          codering === "gzip" || codering === "x-gzip"
            ? response.pipe(zlib.createGunzip())
            : codering === "deflate"
              ? response.pipe(zlib.createInflate())
              : codering === "br"
                ? response.pipe(zlib.createBrotliDecompress())
                : response;

        const stukken: Buffer[] = [];
        let gelezen = 0;
        let klaar = false;
        const afronden = () => {
          if (klaar) return;
          klaar = true;
          verzoek.destroy();
          const bytes = Buffer.concat(stukken);
          resolve({ status, headers: response.headers, html: decodeer(bytes, soort) });
        };
        stroom.on("data", (stuk: Buffer) => {
          if (klaar) return;
          stukken.push(stuk);
          gelezen += stuk.length;
          // Alles wat we zoeken staat in de kop; de rest van de pagina is niet nodig.
          if (gelezen >= MAX_BYTES || /<\/head\s*>/i.test(stuk.toString("latin1"))) afronden();
        });
        const mislukt = (error: Error) => (stukken.length > 0 ? afronden() : reject(error));
        stroom.on("end", afronden);
        stroom.on("error", mislukt);
        if (stroom !== response) response.on("error", mislukt);
      },
    );
    verzoek.on("error", reject);
  });
}

/** Bytes naar tekst, in de tekenset die de server of de pagina zelf opgeeft. */
function decodeer(bytes: Buffer, soort: string): string {
  const uitKop = /charset=["']?([\w-]+)/.exec(soort)?.[1];
  const kop = bytes.subarray(0, 4096).toString("latin1");
  const uitPagina = /<meta[^>]+charset=["']?([\w-]+)/i.exec(kop)?.[1];
  for (const label of [uitKop, uitPagina, "utf-8"]) {
    if (!label) continue;
    try {
      return new TextDecoder(label).decode(bytes);
    } catch {
      // Onbekende tekenset: probeer de volgende.
    }
  }
  return bytes.toString("utf8");
}

const NAMEN: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  laquo: "«",
  raquo: "»",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  bull: "•",
  middot: "·",
  euro: "€",
  copy: "©",
  reg: "®",
  trade: "™",
  aelig: "æ",
  AElig: "Æ",
  oslash: "ø",
  Oslash: "Ø",
  szlig: "ß",
};
const ACCENTEN: Record<string, string> = {
  acute: "́",
  grave: "̀",
  circ: "̂",
  uml: "̈",
  tilde: "̃",
  ring: "̊",
  cedil: "̧",
};

/** HTML-entiteiten terug naar tekens: &amp; &#233; &#xE9; &eacute; ... */
export function decodeerEntiteiten(tekst: string): string {
  return tekst.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);?/gi, (geheel, naam: string) => {
    if (naam[0] === "#") {
      const code = naam[1] === "x" || naam[1] === "X" ? parseInt(naam.slice(2), 16) : parseInt(naam.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : geheel;
    }
    if (NAMEN[naam] !== undefined) return NAMEN[naam]!;
    const accent = /^([a-z])(acute|grave|circ|uml|tilde|ring|cedil)$/i.exec(naam);
    if (accent) return `${accent[1]}${ACCENTEN[accent[2]!]}`.normalize("NFC");
    return geheel;
  });
}

function netjes(ruw: string): string | null {
  const tekst = decodeerEntiteiten(ruw.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
  if (tekst === "") return null;
  return tekst.length > MAX_TITEL ? `${tekst.slice(0, MAX_TITEL - 1).trimEnd()}…` : tekst;
}

/**
 * De titel uit de HTML. Eerst og:title (die is meestal schoner, zonder
 * "| Booking.com" erachter), dan twitter:title, dan de gewone <title>.
 */
export function titelUitHtml(html: string): string | null {
  const kop = html.split(/<\/head\s*>/i)[0] ?? html;
  const meta: Record<string, string> = {};
  for (const [tag] of kop.matchAll(/<meta\b[^>]*>/gi)) {
    const attributen: Record<string, string> = {};
    for (const a of tag.matchAll(/([\w:-]+)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
      attributen[a[1]!.toLowerCase()] = a[3] ?? a[4] ?? a[5] ?? "";
    }
    const sleutel = (attributen.property ?? attributen.name ?? "").toLowerCase();
    if (sleutel && attributen.content !== undefined && meta[sleutel] === undefined) {
      meta[sleutel] = attributen.content;
    }
  }
  for (const sleutel of ["og:title", "twitter:title"]) {
    const waarde = meta[sleutel];
    if (waarde !== undefined) {
      const titel = netjes(waarde);
      if (titel !== null) return titel;
    }
  }
  const titel = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(kop)?.[1];
  return titel === undefined ? null : netjes(titel);
}

const cache = new Map<string, { titel: string | null; tot: number }>();

/** De titel van de pagina achter een (al gecontroleerde) http(s)-link, of null. */
export async function haalPaginaTitel(link: string): Promise<string | null> {
  if (!config.extern.enabled) return null;

  const bewaard = cache.get(link);
  if (bewaard && bewaard.tot > Date.now()) return bewaard.titel;

  const signaal = AbortSignal.timeout(config.extern.timeoutMs);
  let titel: string | null = null;
  let url = new URL(link);
  try {
    for (let stap = 0; stap <= MAX_OMLEIDINGEN; stap += 1) {
      const antwoord = await haalOp(url, signaal);
      const verder = antwoord.headers.location;
      if (antwoord.status >= 300 && antwoord.status < 400 && verder) {
        url = new URL(verder, url);
        if (url.protocol !== "http:" && url.protocol !== "https:") break;
        continue;
      }
      if (antwoord.html !== null) titel = titelUitHtml(antwoord.html);
      else meld(url, `status ${antwoord.status}`);
      break;
    }
  } catch (error) {
    const e = error as NodeJS.ErrnoException;
    meld(url, e.name === "AbortError" || e.name === "TimeoutError" ? "timeout" : (e.code ?? e.name));
  }

  if (cache.size >= CACHE_GROOTTE) cache.delete(cache.keys().next().value!);
  cache.set(link, { titel, tot: Date.now() + config.extern.cacheMinuten * 60_000 });
  return titel;
}

/** Alleen de website in het log, niet de hele link. */
function meld(url: URL, reden: string): void {
  process.stdout.write(
    `${JSON.stringify({ level: 30, msg: "paginatitel niet opgehaald", host: url.hostname, reden })}\n`,
  );
}
