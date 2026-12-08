/**
 * Un indicatif inconnu est gardé tel quel (jamais réinterprété en +41).
 * Normalisation de numéros de téléphone (sans lib lourde).
 * Stockage E.164 (+41790000000), affichage formaté (+41 79 000 00 00).
 * Couvre CH / FR / GB / DE / IT / US ; défaut CH.
 */

export type Country = "CH" | "FR" | "GB" | "DE" | "IT" | "US";

const DIAL: Record<Country, string> = { CH: "41", FR: "33", GB: "44", DE: "49", IT: "39", US: "1" };

// Ordre : codes longs d'abord pour une détection sûre par préfixe.
const DIAL_ENTRIES = (Object.entries(DIAL) as [Country, string][]).sort((a, b) => b[1].length - a[1].length);

const HINT_MAP: Record<string, Country> = {
  CH: "CH", SUISSE: "CH", SWITZERLAND: "CH", SWISS: "CH",
  FR: "FR", FRANCE: "FR", FRANCAIS: "FR", FRANÇAIS: "FR", FRENCH: "FR", PARIS: "FR",
  GB: "GB", UK: "GB", "ROYAUME-UNI": "GB", ANGLETERRE: "GB", ENGLAND: "GB", LONDON: "GB", LONDRES: "GB", BRITISH: "GB",
  DE: "DE", ALLEMAGNE: "DE", GERMANY: "DE", DEUTSCHLAND: "DE", GERMAN: "DE", BERLIN: "DE",
  IT: "IT", ITALIE: "IT", ITALY: "IT", ITALIA: "IT", ROME: "IT", MILAN: "IT",
  US: "US", USA: "US", "ÉTATS-UNIS": "US", "ETATS-UNIS": "US", AMERICAIN: "US", AMÉRICAIN: "US",
};

/** Convertit un indice (code pays ou mot) en `Country`. Défaut CH. */
export function toCountry(hint?: string | null): Country {
  if (!hint) return "CH";
  const key = hint
    .trim()
    .toUpperCase()
    .normalize("NFC");
  if (key in HINT_MAP) return HINT_MAP[key];
  // recherche par mot contenu (ex. « numéro français »)
  for (const [word, c] of Object.entries(HINT_MAP)) {
    if (key.includes(word)) return c;
  }
  return "CH";
}

function group(country: Country, nat: string): string {
  if (country === "CH" && nat.length === 9) return `${nat.slice(0, 2)} ${nat.slice(2, 5)} ${nat.slice(5, 7)} ${nat.slice(7)}`;
  if (country === "FR" && nat.length === 9) return `${nat.slice(0, 1)} ${nat.slice(1, 3)} ${nat.slice(3, 5)} ${nat.slice(5, 7)} ${nat.slice(7)}`;
  if (country === "US" && nat.length === 10) return `${nat.slice(0, 3)} ${nat.slice(3, 6)} ${nat.slice(6)}`;
  // générique : groupes de 2 (avec un chiffre isolé possible en tête)
  const out: string[] = [];
  let i = nat.length % 2;
  if (i) out.push(nat.slice(0, i));
  for (; i < nat.length; i += 2) out.push(nat.slice(i, i + 2));
  return out.join(" ");
}

function splitE164(e164: string): { country: Country; cc: string; nat: string } {
  const digits = e164.replace(/[^\d]/g, "");
  const match = DIAL_ENTRIES.find(([, d]) => digits.startsWith(d));
  const country = match ? match[0] : "CH";
  const cc = match ? match[1] : DIAL.CH;
  return { country, cc, nat: digits.slice(cc.length) };
}

/** E.164 → affichage groupé (« +41 79 000 00 00 ») ; indicatif inconnu : tel quel, jamais réinterprété. */
export function displayPhone(e164: string): string {
  const digits = e164.replace(/[^\d]/g, "");
  if (!DIAL_ENTRIES.some(([, d]) => digits.startsWith(d))) return `+${digits}`;
  const { country, cc, nat } = splitE164(e164);
  return `+${cc} ${group(country, nat)}`;
}

/** Numéro brut (+ indice pays) → { e164, display }. */
export function normalizePhone(raw: string, hint?: string | null): { e164: string; display: string } {
  const s = raw.replace(/[^\d+]/g, "");
  let cc: string;
  let nat: string;

  if (s.startsWith("+") || s.startsWith("00")) {
    const digits = s.replace(/^\+/, "").replace(/^00/, "");
    const match = DIAL_ENTRIES.find(([, d]) => digits.startsWith(d));
    if (match) {
      cc = match[1];
      nat = digits.slice(cc.length);
    } else {
      // Indicatif hors CH/FR/GB/DE/IT/US (+972, +34…) : le numéro est déjà complet,
      // on le garde tel quel (avant : préfixé +41, donc corrompu).
      return { e164: `+${digits}`, display: `+${digits}` };
    }
  } else {
    cc = DIAL[toCountry(hint)];
    nat = s.replace(/^0+/, ""); // numéro national : on retire le 0 de préfixe
  }

  const e164 = `+${cc}${nat}`;
  return { e164, display: displayPhone(e164) };
}
