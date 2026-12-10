// api/download.js — turns a letter into a Word (.docx) file
// Version 2 — December 2026 (free preview)
// Changes from version 1:
// - Bullet lines no longer print twice (the old version added the text AND the runs).
// - Errors no longer send technical details back to the browser.
// Nothing is saved: the letter is built in memory and sent straight back.

const { Document, Packer, Paragraph, TextRun } = require("docx");

function toRuns(text) {
  // Supports **bold** text; everything else is plain.
  return text.split(/(\*\*[^*]+\*\*)/).filter(Boolean).map(part =>
    part.startsWith("**") && part.endsWith("**")
      ? new TextRun({ text: part.slice(2, -2), bold: true })
      : new TextRun(part)
  );
}

module.exports = async function handler(req, res) {
  // The free preview runs on two addresses, so both are allowed.
  const allowed = ["https://freemium-frontend.vercel.app", "https://freedemo.medcoursepro.com"];
  res.setHeader("Access-Control-Allow-Origin", allowed.includes(req.headers.origin) ? req.headers.origin : "null");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Origin, Content-Type, Accept");
  res.setHeader("Access-Control-Allow-Credentials", "true");

  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  try {
    const { letterContent } = req.body;
    if (!letterContent || typeof letterContent !== "string" || letterContent.length > 8000) {
      return res.status(400).json({ error: "Missing or invalid letterContent." });
    }

    const paragraphs = [];
    for (const block of letterContent.split(/\n{2,}/)) {
      for (const line of block.split("\n").filter(l => l.trim())) {
        const bullet = line.match(/^\s*[-•*]\s+(.*)/);
        paragraphs.push(bullet
          ? new Paragraph({ children: toRuns(bullet[1]), bullet: { level: 0 } })
          : new Paragraph({ children: toRuns(line) }));
      }
      paragraphs.push(new Paragraph({})); // blank line between paragraphs
    }

    const doc = new Document({ sections: [{ children: paragraphs }] });
    const buffer = await Packer.toBuffer(doc);

    res.setHeader("Content-Disposition", "attachment; filename=appeal-letter.docx");
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    return res.send(buffer);
  } catch (error) {
    console.error("Download generation error:", error?.name || "Error");
    return res.status(500).json({ error: "Failed to generate document" });
  }
};
