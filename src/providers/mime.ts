import type { Address } from "./types";
export function htmlToText(html: string) {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Parses "Name <a@b.c>, d@e.f" into addresses. Good enough for display and reply-all; not a full RFC 5322 parser.
export function parseAddressList(header: string | null | undefined): Address[] {
  if (!header) return [];
  return header
    .split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const angle = part.match(/^(.*)<([^>]+)>\s*$/);
      if (angle)
        return { name: angle[1]!.trim().replace(/^"|"$/g, "") || null, address: angle[2]!.trim().toLowerCase() };
      return { name: null, address: part.toLowerCase() };
    });
}
