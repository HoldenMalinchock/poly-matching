const res = await fetch("https://gamma-api.polymarket.com/tags?limit=500");
const tags: Array<{ id: string; label: string; slug: string }> = await res.json();

const politicsRelated = tags.filter((t) =>
  /politic|election|president|senate|house|governor|congress|trump|biden|democrat|republican|primary|midterm|ballot|legal|federal|geopolit|2024-election|2026/i
    .test(`${t.label} ${t.slug}`)
);

console.log(`Found ${politicsRelated.length} politics-related tags:\n`);
for (const t of politicsRelated) {
  console.log(`  id=${t.id.padEnd(8)} slug=${t.slug.padEnd(40)} label="${t.label}"`);
}
