export const RESOLVER_PROMPT = `Two devices changed the same memory file. Return only the final file content, with no code fence and no explanation.
Keep the more developed version of the fact. When each side adds something, combine them. Keep the frontmatter valid. Do not invent content.
If one side deleted the file and the other side's change is older than the deletion, reply with exactly: DELETE`;
