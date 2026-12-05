import { DOMParser, XMLSerializer, type Element as XmlElement } from "@xmldom/xmldom";

export interface DashProxyTarget {
  url: string;
  referer?: string;
  ua?: string;
  exp?: number;
}

export class ProtectedDashManifestError extends Error {
  constructor() {
    super("Protected DASH manifests are not supported.");
  }
}

export class UnsupportedDashManifestError extends Error {
  constructor() {
    super("The DASH manifest uses an unsupported structure or URL template.");
  }
}

type SignProxyUrl = (target: DashProxyTarget) => Promise<string>;

const DASH_MACROS = new Set(["Bandwidth", "Number", "RepresentationID", "SubNumber", "Time"]);
const TEMPLATE_MACRO = /\$([A-Za-z][A-Za-z0-9]*)(?:%0(\d{1,2})d)?\$/g;
const URL_ATTRIBUTES: Record<string, string[]> = {
  Initialization: ["sourceURL"],
  RepresentationIndex: ["sourceURL"],
  SegmentTemplate: ["media", "initialization", "index"],
  SegmentURL: ["media", "index"],
};

export function expandDashTemplate(
  target: DashProxyTarget,
  query: URLSearchParams,
): DashProxyTarget | null {
  let url = target.url;
  const macros = [...url.matchAll(TEMPLATE_MACRO)];
  for (const [, macro, width] of macros) {
    if (!macro || !DASH_MACROS.has(macro)) return null;
    if (width && Number(width) > 20) return null;
    const value = query.get(`dash_${macro}`);
    if (value === null) return null;
    const validValue =
      macro === "RepresentationID"
        ? /^[A-Za-z0-9._~-]{1,128}$/.test(value)
        : /^\d{1,20}$/.test(value);
    if (!validValue) return null;
    url = url.replace(
      new RegExp(`\\$${macro}(?:%0(\\d{1,2})d)?\\$`, "g"),
      (_match, formatWidth: string | undefined) =>
        formatWidth ? value.padStart(Number(formatWidth), "0") : value,
    );
  }
  return macros.length ? { ...target, url } : target;
}

function localName(element: XmlElement): string {
  return element.localName || element.tagName.split(":").pop() || element.tagName;
}

function dashMacros(value: string): string[] {
  if (value.includes("$$")) throw new UnsupportedDashManifestError();
  const matches = [...value.matchAll(TEMPLATE_MACRO)];
  if ([...value.matchAll(/\$[^$]+\$/g)].length !== matches.length) {
    throw new UnsupportedDashManifestError();
  }
  if (matches.some((match) => match[2] && Number(match[2]) > 20)) {
    throw new UnsupportedDashManifestError();
  }
  const macros = matches.map((match) => match[1]);
  if (macros.some((macro) => !DASH_MACROS.has(macro))) {
    throw new UnsupportedDashManifestError();
  }
  return [...new Set(macros)];
}

async function proxiedUrl(
  raw: string,
  base: URL,
  parent: DashProxyTarget,
  signProxyUrl: SignProxyUrl,
): Promise<string> {
  const macros = dashMacros(raw);
  let upstream: URL;
  try {
    upstream = new URL(raw, base);
  } catch {
    throw new UnsupportedDashManifestError();
  }
  if (!["http:", "https:"].includes(upstream.protocol) || upstream.username || upstream.password) {
    throw new UnsupportedDashManifestError();
  }

  const signed = await signProxyUrl({
    ...parent,
    url: upstream.toString(),
  });
  if (macros.length === 0) return signed;
  const placeholders = macros.map((macro) => `dash_${macro}=$${macro}$`).join("&");
  return `${signed}${signed.includes("?") ? "&" : "?"}${placeholders}`;
}

async function rewriteElement(
  element: XmlElement,
  inheritedBase: URL,
  parent: DashProxyTarget,
  signProxyUrl: SignProxyUrl,
): Promise<void> {
  let base = inheritedBase;
  const childElements = Array.from(element.children);
  const baseElements = childElements.filter((child) => localName(child) === "BaseURL");
  if (baseElements.length > 1) throw new UnsupportedDashManifestError();
  if (baseElements.length === 1) {
    const baseElement = baseElements[0];
    const value = baseElement.textContent?.trim() ?? "";
    if (value) {
      try {
        base = new URL(value, inheritedBase);
      } catch {
        throw new UnsupportedDashManifestError();
      }
      if (!["http:", "https:"].includes(base.protocol) || base.username || base.password) {
        throw new UnsupportedDashManifestError();
      }
    }
    element.removeChild(baseElement);
  }

  const attributes = URL_ATTRIBUTES[localName(element)] ?? [];
  for (const attribute of attributes) {
    const value = element.getAttribute(attribute);
    if (value) {
      element.setAttribute(attribute, await proxiedUrl(value, base, parent, signProxyUrl));
    }
  }

  for (const child of Array.from(element.children)) {
    await rewriteElement(child, base, parent, signProxyUrl);
  }
}

export async function rewriteDashManifest(
  text: string,
  manifestUrl: URL,
  parent: DashProxyTarget,
  signProxyUrl: SignProxyUrl,
): Promise<string> {
  if (/<!DOCTYPE/i.test(text)) throw new UnsupportedDashManifestError();

  const document = new DOMParser({
    onError: (level) => {
      if (level !== "warning") throw new UnsupportedDashManifestError();
    },
  }).parseFromString(text, "application/xml");
  const root = document.documentElement;
  if (!root || localName(root) !== "MPD") throw new UnsupportedDashManifestError();

  if (
    Array.from(document.getElementsByTagName("*")).some(
      (element) => localName(element) === "ContentProtection",
    )
  ) {
    throw new ProtectedDashManifestError();
  }

  await rewriteElement(root, manifestUrl, parent, signProxyUrl);
  return new XMLSerializer().serializeToString(document);
}
