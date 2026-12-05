import type { Person } from "../types/google-apis.ts";
import { ArgumentError } from "./errors.ts";

const rendition = /=s\d+(?:-[a-z0-9]+)*$/i;
const maxPhotoBytes = 16 * 1024 * 1024;

function googlePhotoUrl(value: string): URL | undefined {
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && /^lh\d+\.googleusercontent\.com$/.test(url.hostname) &&
        !url.port && !url.username && !url.password) {
      url.hash = "";
      return url;
    }
  } catch {
    // An unsupported photo reference may still be retained on its own card.
  }
  return undefined;
}

export function savedContactPhoto(person: Person) {
  const custom = person.photos?.filter((photo) =>
    photo.default !== true && photo.url?.trim() &&
    (!photo.metadata?.source?.type || photo.metadata.source.type === "CONTACT")
  ) ?? [];
  const photo = custom.find((photo) => photo.metadata?.sourcePrimary || photo.metadata?.primary) ?? custom[0];
  if (!photo?.url) return undefined;
  const reference = photo.url.trim();
  const url = googlePhotoUrl(reference);
  if (url) url.pathname = url.pathname.replace(rendition, "");
  return { reference, identity: url?.href ?? reference };
}

export function planContactMergePhoto(target: Person, sources: Person[], keepPhoto?: string) {
  const photos = [target, ...sources].flatMap((person, index) => {
    const photo = savedContactPhoto(person);
    if (!photo || !person.resourceName) return [];
    const role = index === 0 ? "target" as const : "source" as const;
    return [{
      ...photo,
      resourceName: person.resourceName,
      displayName: person.names?.[0]?.displayName || undefined,
      role,
    }];
  });
  const targetPhoto = photos.find(({ role }) => role === "target");
  const choice = photos.find(({ resourceName }) => resourceName === keepPhoto);
  if (keepPhoto !== undefined && !choice) {
    throw new ArgumentError("--keep-photo must name a target or source card with a saved custom photo");
  }
  const conflict = new Set(photos.map(({ identity }) => identity)).size > 1;
  const requiresChoice = conflict && !choice;
  const selected = choice ?? (requiresChoice ? undefined : targetPhoto);
  const copyFrom = choice && choice.identity !== targetPhoto?.identity ? choice : undefined;
  return {
    copyFrom,
    targetIdentity: targetPhoto?.identity,
    preview: {
      conflict,
      requiresChoice,
      candidates: photos.map(({ resourceName, displayName, role }) => ({ resourceName, displayName, role })),
      selectedResourceName: selected?.resourceName,
      action: requiresChoice ? "choose" as const : copyFrom ? "copy" as const : "keep" as const,
    },
  };
}

export async function downloadContactMergePhoto(reference: string): Promise<string> {
  const url = googlePhotoUrl(reference);
  if (!url) throw new ArgumentError("The selected photo needs a Google image URL to be copied");
  // Request the original Google image when the supplied URL has a resize suffix.
  url.pathname = url.pathname.replace(rendition, "=s0");

  const response = await fetch(url, {
    redirect: "error",
    credentials: "omit",
    signal: AbortSignal.timeout(10_000),
  }).catch(() => {
    throw new ArgumentError("Could not download the selected Google contact photo");
  });
  const mime = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (!response.ok || !response.body || !mime?.startsWith("image/") || mime === "image/svg+xml" ||
      Number(response.headers.get("content-length")) > maxPhotoBytes) {
    await response.body?.cancel().catch(() => {});
    throw new ArgumentError("Google did not return a supported contact photo within the download size limit");
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxPhotoBytes) throw new ArgumentError("The selected photo exceeds the download size limit");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (!size) throw new ArgumentError("Google returned an empty contact photo");
  return Buffer.concat(chunks, size).toString("base64");
}
