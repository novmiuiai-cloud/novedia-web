const RULES = [
  { id: "night", label: "Night Vibes", triggers: ["night", "malam", "neon", "midnight", "dark", "citylight"], caption: "Crisp night visuals preserved in original clarity.", tags: ["#nightvibes", "#citylights", "#aesthetic"] },
  { id: "sunset", label: "Golden Hour", triggers: ["sunset", "senja", "sunrise", "golden", "dawn", "dusk", "sky"], caption: "Golden hour tones rendered with smooth natural detail.", tags: ["#goldenhour", "#sunsetvibes", "#cinematic"] },
  { id: "nature", label: "Nature & Flora", triggers: ["nature", "alam", "leaf", "leaves", "daun", "flower", "bunga", "forest", "hutan", "tree", "green", "garden"], caption: "Peaceful nature details captured in sharp lossless quality.", tags: ["#naturelovers", "#slowliving", "#aesthetic"] },
  { id: "bird", label: "Birds & Wildlife", triggers: ["bird", "burung", "wildlife", "wing", "nest", "eagle", "sparrow", "pigeon", "kicau"], caption: "Quiet wildlife moments in crisp natural motion.", tags: ["#wildlife", "#birdwatching", "#nature"] },
  { id: "coffee", label: "Coffee & Chill", triggers: ["coffee", "kopi", "cafe", "latte", "espresso", "morning", "pagi", "brew"], caption: "Slow morning brew captured in clean high definition.", tags: ["#coffeetime", "#morningvibes", "#aesthetic"] },
  { id: "city", label: "Urban & Street", triggers: ["city", "kota", "jakarta", "bandung", "surabaya", "street", "urban", "traffic", "walk"], caption: "Urban street atmosphere with clean punchy contrast.", tags: ["#streetview", "#urbanvibes", "#cinematic"] },
  { id: "travel", label: "Travel & Scenic", triggers: ["travel", "trip", "beach", "pantai", "mountain", "gunung", "bali", "road", "view"], caption: "Scenic journey preserved without compression loss.", tags: ["#travelreels", "#scenicview", "#wanderlust"] },
  { id: "rain", label: "Rain & Calm", triggers: ["rain", "hujan", "storm", "drop", "calm", "cozy", "chill"], caption: "Calm rainy mood rendered with crisp highlight detail.", tags: ["#rainyvibes", "#calm", "#aesthetic"] },
  { id: "auto", label: "Clean HD", triggers: [], caption: "Clean high-definition visuals optimized for zero-lag playback.", tags: ["#hdvideo", "#cinematic", "#cleanvisuals"] }
];

function tokenize(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/\.[a-z0-9]+$/i, "")
    .split(/[^a-z0-9]+/)
    .filter(t => t.length >= 3);
}

function generateCaption({ filename = "", category = "auto", info = {} } = {}) {
  let rule = category !== "auto" ? RULES.find(r => r.id === category) : null;
  if (!rule) {
    const tokens = new Set(tokenize(filename));
    rule = RULES.find(r => r.triggers.some(tr => tokens.has(tr) || tokens.has(tr + "s"))) || RULES[RULES.length - 1];
  }
  const resTag = (info.width >= 2160 || info.height >= 2160) ? "#4kvideo" : null;
  const niche = [...rule.tags];
  if (resTag && !niche.includes(resTag)) niche[2] = resTag;
  const tags = Array.from(new Set(["#novedia", "#fyp", ...niche])).slice(0, 5);
  return {
    category: rule.id,
    label: rule.label,
    text: `${rule.caption}\n\n${tags.join(" ")}`,
    hashtags: tags
  };
}

module.exports = { generateCaption, PRESETS: RULES.map(r => ({ id: r.id, label: r.label })) };
