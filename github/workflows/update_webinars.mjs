import fs from "node:fs/promises";
import path from "node:path";

const DATA_FILE = path.resolve("data/seminare.json");
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";

const ALLOWED_TOPICS = new Set([
  "ki",
  "video",
  "lernen",
  "medien",
  "fuehrung",
  "a11y",
  "nocode"
]);

function getMonthStrings() {
  const now = new Date();
  const curr = new Date(now.getFullYear(), now.getMonth(), 1);
  const next = new Date(now.getFullYear(), now.getMonth() + 1, 1);

  const fmtYm = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  const fmtLabel = d =>
    new Intl.DateTimeFormat("de-DE", { month: "long", year: "numeric" }).format(d);

  return {
    currentYM: fmtYm(curr),
    nextYM: fmtYm(next),
    currentLabel: fmtLabel(curr),
    nextLabel: fmtLabel(next)
  };
}

function isBlockedUrl(url) {
  const lower = String(url || "").toLowerCase();
  return lower.includes("handelsblatt.com/webinare");
}

function sanitizeItems(rawItems) {
  const seen = new Set();
  const clean = [];

  for (const item of rawItems) {
    if (!item || typeof item !== "object") continue;
    if (!item.title || !item.provider || !item.url) continue;
    if (!/^https?:\/\//i.test(item.url) || isBlockedUrl(item.url)) continue;

    const period = item.period === "ondemand" ? "ondemand" : "live";
    const isoDate =
      period === "live" && /^\d{4}-\d{2}-\d{2}$/.test(String(item.isoDate || ""))
        ? item.isoDate
        : null;

    if (period === "live" && !isoDate) continue;

    const topics = Array.isArray(item.topics)
      ? item.topics.filter(t => ALLOWED_TOPICS.has(t))
      : ["ki"];

    const key = `${item.title.trim().toLowerCase()}|${isoDate || "ondemand"}`;
    if (seen.has(key)) continue;
    seen.add(key);

    clean.push({
      period,
      isoDate,
      date: String(item.date || isoDate || "On-Demand"),
      title: String(item.title).trim(),
      provider: String(item.provider).trim(),
      topics: topics.length > 0 ? topics : ["ki"],
      topicLabel: String(item.topicLabel || "Weiterbildung"),
      desc: String(item.desc || "").trim(),
      regRequired: Boolean(item.regRequired),
      regText: String(
        item.regText ||
          (item.regRequired ? "Kostenlos · Anmeldung erforderlich" : "Kostenlos · Ohne Anmeldung")
      ),
      url: String(item.url).trim()
    });
  }

  return clean;
}

async function fetchLiveWebinarsViaGemini({ currentYM, nextYM, currentLabel, nextLabel }) {
  const prompt = `
Du bist der "Monthly Webinar Finder". Suche im Web nach allen aktuell verfügbaren, wirklich KOSTENLOSEN Live-Webinaren für ${currentLabel} (${currentYM}) und ${nextLabel} (${nextYM}) zu diesen Themen:
- Kern-Themen: Medien, Künstliche Intelligenz (KI), Videoproduktion, Adobe Workflows, DaVinci Resolve, Lern-Apps/EdTech, Teamführung/Leadership.
- Erweiterte Themen: No-Code/Low-Code-Automatisierung (z. B. n8n, MCP), digitale Barrierefreiheit (WCAG/BFSG), Storytelling, KI-Agenten.

Priorisiere insbesondere:
- waf-seminar.de/rubrik/kostenlose-webinare
- education.omr.com/pages/kostenlose-online-seminare
- omt.de/social-media-webinare/ und omt.de/webinare/
- open.vhb.org/kursliste
- lernbereich.wb-web.de
- bildungsserver.de
- imoox.at/mooc/
- Friedrich-Ebert-Stiftung (nur kostenfreie Webinare)
- Blackmagic Design, Haufe Akademie (nur kostenfreie), KI-Campus, openHPI, e-teaching.org, AI Factory Austria, A11y HUB.

WICHTIGE REGELN:
1. Nutze NIEMALS live.handelsblatt.com/webinare/.
2. Nimm nur kostenlose Live-Webinare auf (keine bezahlten Seminare).
3. Liste möglichst alle gefundenen Live-Termine der beiden Monate (${currentYM} und ${nextYM}), nicht nur eine kleine Auswahl.
4. Gib ausschließlich ein gültiges JSON-Array zurück (ohne Markdown-Erklärungstext), bei dem jedes Objekt exakt diese Felder hat:
{
  "period": "live",
  "isoDate": "YYYY-MM-DD",
  "date": "z. B. Di, 19.01.2027 · 14:00–15:00 Uhr",
  "title": "Titel des Webinars",
  "provider": "Anbietername",
  "topics": ["ki"], // gültige Werte: "ki", "video", "lernen", "medien", "fuehrung", "a11y", "nocode"
  "topicLabel": "Kurzes Themen-Label",
  "desc": "1 Satz Beschreibung",
  "regRequired": true,
  "regText": "Kostenlos · Anmeldung erforderlich",
  "url": "Direkte verifizierte URL zur Event-/Anmeldeseite"
}
`.trim();

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`;

  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      tools: [{ google_search: {} }],
      generationConfig: { temperature: 0.2 }
    })
  });

  if (!response.ok) {
    throw new Error(`Gemini API Fehler: ${response.status} ${await response.text()}`);
  }

  const data = await response.json();
  const text = data?.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("\n") || "";
  const match = text.match(/\[[\s\S]*\]/);
  if (!match) {
    throw new Error("Kein JSON-Array in der Gemini-Antwort gefunden.");
  }

  return JSON.parse(match[0]);
}

async function main() {
  const months = getMonthStrings();
  const existingRaw = await fs.readFile(DATA_FILE, "utf-8");
  const existingData = JSON.parse(existingRaw);
  const existingItems = Array.isArray(existingData.items) ? existingData.items : [];

  // Kuratierte On-Demand-Kurse immer behalten
  const onDemandItems = existingItems.filter(i => i.period === "ondemand");

  // Bestehende Live-Termine ab aktuellem Monat behalten (Fallback / Ergänzung)
  const validExistingLive = existingItems.filter(
    i => i.period === "live" && i.isoDate && i.isoDate.slice(0, 7) >= months.currentYM
  );

  let updatedLive = validExistingLive;

  if (GEMINI_API_KEY) {
    console.log(`Starte Web-Suche für ${months.currentLabel} & ${months.nextLabel}…`);
    try {
      const freshRaw = await fetchLiveWebinarsViaGemini(months);
      const freshClean = sanitizeItems(freshRaw).filter(
        i => i.isoDate && i.isoDate.slice(0, 7) >= months.currentYM
      );

      if (freshClean.length > 0) {
        // Neue Funde mit bestehenden künftigen Terminen zusammenführen
        updatedLive = sanitizeItems([...freshClean, ...validExistingLive]);
        console.log(`${freshClean.length} neue/aktuelle Live-Termine verarbeitet.`);
      } else {
        console.warn("Keine gültigen neuen Live-Termine gefunden – behalte bestehenden Bestand.");
      }
    } catch (err) {
      console.error("Fehler bei Live-Aktualisierung, nutze Fallback:", err.message);
    }
  } else {
    console.log("Kein GEMINI_API_KEY gesetzt – bereinige nur abgelaufene Vormonats-Termine.");
  }

  const finalItems = sanitizeItems([...updatedLive, ...onDemandItems]);

  const output = {
    meta: {
      updatedAt: new Date().toISOString(),
      currentMonth: months.currentYM,
      nextMonth: months.nextYM,
      source: GEMINI_API_KEY ? "Automatischer GitHub-Action-Lauf (Search Grounding)" : "Automatische Datumsbereinigung"
    },
    items: finalItems
  };

  await fs.writeFile(DATA_FILE, JSON.stringify(output, null, 2) + "\n", "utf-8");
  console.log(`Fertig: ${finalItems.length} Einträge in data/seminare.json gespeichert.`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});