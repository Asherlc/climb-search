export function slug(name) {
  return name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '') || 'unnamed';
}

export function assignSlugs(names) {
  const used = new Set();
  return names.map(name => {
    const base = slug(name);
    if (!used.has(base)) {
      used.add(base);
      return base;
    }
    let suffix = 2;
    while (used.has(base + '-' + suffix)) suffix++;
    const result = base + '-' + suffix;
    used.add(result);
    return result;
  });
}

// The directory section is the first path segment.
export function sectionSlug(name) {
  return slug(name);
}
