// Obsidian tag syntax: Unicode letters/digits/_/-//, with at least one non-digit,
// so "#09-foo" and "#Trigonométrie" are tags but a pure number "#123" is not.
export const TAG_SOURCE = "(?:^|\\s)#([\\p{L}\\p{N}_/-]*[\\p{L}_/-][\\p{L}\\p{N}_/-]*)";
