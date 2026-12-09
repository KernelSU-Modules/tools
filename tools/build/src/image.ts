// Image type sniffing and SVG sanitizing. Copied images are typed by their bytes, never by
// the remote Content-Type or file extension.
import { lexer, parse, tokenize, tokenTypes } from 'css-tree';
import { Parser } from 'htmlparser2';

export type ImageExt = 'png' | 'jpg' | 'gif' | 'webp' | 'svg';

const td = new TextDecoder('utf-8', { fatal: false });

function startsWith(b: Uint8Array, sig: number[], offset = 0): boolean {
  if (b.length < offset + sig.length) return false;
  return sig.every((v, i) => b[offset + i] === v);
}

export function sniffImage(b: Uint8Array): ImageExt | null {
  if (startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
  if (startsWith(b, [0xff, 0xd8, 0xff])) return 'jpg';
  if (startsWith(b, [0x47, 0x49, 0x46, 0x38]) && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) return 'gif';
  if (startsWith(b, [0x52, 0x49, 0x46, 0x46]) && startsWith(b, [0x57, 0x45, 0x42, 0x50], 8)) return 'webp';
  if (looksLikeSvg(b)) return 'svg';
  return null;
}

function looksLikeSvg(b: Uint8Array): boolean {
  let s = td.decode(b.subarray(0, 4096)).replace(/^﻿/, '');
  for (;;) {
    s = s.trimStart();
    if (s.startsWith('<?xml')) {
      const i = s.indexOf('?>');
      if (i < 0) return false;
      s = s.slice(i + 2);
    } else if (s.startsWith('<!--')) {
      const i = s.indexOf('-->');
      if (i < 0) return false;
      s = s.slice(i + 3);
    } else if (/^<!doctype/i.test(s)) {
      const i = s.indexOf('>');
      if (i < 0 || s.slice(0, i).includes('[')) return false; // internal DTD subset (entities) refused
      s = s.slice(i + 1);
    } else break;
  }
  return /^<svg[\s>/]/.test(s);
}

const SVG_TAGS = new Set([
  'svg', 'g', 'defs', 'title', 'desc', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text',
  'tspan', 'lineargradient', 'radialgradient', 'stop', 'clippath', 'mask', 'symbol', 'use', 'pattern', 'filter',
  'fegaussianblur', 'feoffset', 'femerge', 'femergenode', 'fecolormatrix', 'feblend', 'feflood', 'fecomposite',
  'fedropshadow', 'metadata',
]);
/** Removed together with their content. */
const SVG_DROP = new Set(['script', 'style', 'foreignobject', 'iframe', 'image', 'animate', 'animatemotion',
  'animatetransform', 'animatecolor', 'set', 'discard', 'handler', 'listener', 'feimage', 'video', 'audio', 'canvas',
  'object', 'embed', 'html', 'body']);

const XLINK_NS = 'http://www.w3.org/1999/xlink';
const SVG_REFERENCE_TAGS = new Set(['use', 'lineargradient', 'radialgradient', 'pattern']);
const SVG_INLINE_PAINT_ATTRS = new Set(
  ('fill fill-opacity fill-rule stroke stroke-width stroke-opacity stroke-linecap stroke-linejoin ' +
    'font-family font-size font-weight font-style text-anchor opacity color').split(' '),
);
const SVG_COLOR_FUNCTIONS = new Set(['rgb(', 'rgba(', 'hsl(', 'hsla(']);

const SVG_ATTRS = new Set(
  (
    'id class viewbox width height x y x1 y1 x2 y2 cx cy r rx ry fx fy d points fill fill-opacity fill-rule clip-rule ' +
    'stroke stroke-width stroke-linecap stroke-linejoin stroke-miterlimit stroke-dasharray stroke-dashoffset ' +
    'stroke-opacity opacity transform gradientunits gradienttransform spreadmethod offset stop-color stop-opacity ' +
    'clip-path clippathunits mask maskunits maskcontentunits pattern patternunits patterncontentunits ' +
    'patterntransform font-family font-size font-weight font-style text-anchor dominant-baseline ' +
    'alignment-baseline baseline-shift letter-spacing word-spacing textlength lengthadjust xmlns ' +
    'version preserveaspectratio role aria-label aria-hidden shape-rendering text-rendering ' +
    'color-interpolation-filters visibility display dx dy filter in in2 stddeviation result mode operator values ' +
    'type flood-color flood-opacity k1 k2 k3 k4 color overflow xml:space'
  ).split(/\s+/),
);

const SVG_CASE: Record<string, string> = {
  viewbox: 'viewBox', lineargradient: 'linearGradient', radialgradient: 'radialGradient', clippath: 'clipPath',
  gradientunits: 'gradientUnits', gradienttransform: 'gradientTransform', spreadmethod: 'spreadMethod',
  clippathunits: 'clipPathUnits', maskunits: 'maskUnits', maskcontentunits: 'maskContentUnits',
  patternunits: 'patternUnits', patterncontentunits: 'patternContentUnits', patterntransform: 'patternTransform',
  textlength: 'textLength', lengthadjust: 'lengthAdjust', preserveaspectratio: 'preserveAspectRatio',
  stddeviation: 'stdDeviation', fegaussianblur: 'feGaussianBlur', feoffset: 'feOffset', femerge: 'feMerge',
  femergenode: 'feMergeNode', fecolormatrix: 'feColorMatrix', feblend: 'feBlend', feflood: 'feFlood',
  fecomposite: 'feComposite', fedropshadow: 'feDropShadow',
};

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;',
  );
}

function safeValue(name: string, value: string, allowLocalUrls = true): string | null {
  if (value.length > 65536) return null;
  // eslint-disable-next-line no-control-regex
  const v = value.replace(/[\u0000- ]/g, '').toLowerCase();
  if (name === 'href') return /^#[^\s"'<>]+$/.test(value.trim()) ? value.trim() : null;
  if (name === 'xmlns') return value === 'http://www.w3.org/2000/svg' ? value : null;
  if (/(?:javascript|vbscript|data):|expression\(|@import|<|>/.test(v)) return null;
  // Only local references in url(...).
  const urls = v.match(/url\(([^)]*)\)/g) ?? [];
  if (urls.some((u) => !allowLocalUrls || !/^url\(['"]?#[^'"()]+['"]?\)$/.test(u))) return null;
  return value;
}

function xlinkPrefixes(attrs: Record<string, string>, inherited: ReadonlySet<string>): ReadonlySet<string> {
  let prefixes: Set<string> | undefined;
  for (const [name, value] of Object.entries(attrs)) {
    if (!name.startsWith('xmlns:')) continue;
    const prefix = name.slice('xmlns:'.length);
    prefixes ??= new Set(inherited);
    if (value === XLINK_NS) prefixes.add(prefix);
    else prefixes.delete(prefix);
  }
  return prefixes ?? inherited;
}

function svgHref(attrs: Record<string, string>, prefixes: ReadonlySet<string>): string | undefined {
  if (Object.hasOwn(attrs, 'href')) return attrs.href;
  for (const prefix of prefixes) {
    const name = `${prefix}:href`;
    if (Object.hasOwn(attrs, name)) return attrs[name];
  }
}

function inlinePaint(style: string | undefined): Map<string, { value: string; important: boolean }> | undefined {
  // A style attribute contains declarations. Skip blocks before parsing untrusted CSS.
  if (!style || style.length > 65536) return;
  if (style.includes('{')) {
    let hasBlock = false;
    tokenize(style, (type) => { if (type === tokenTypes.LeftCurlyBracket) hasBlock = true; });
    if (hasBlock) return;
  }
  const declarations = parse(style, { context: 'declarationList', parseValue: false, parseAtrulePrelude: false });
  if (declarations.type !== 'DeclarationList') return;
  const properties = new Map<string, { value: string; important: boolean }>();
  for (const declaration of declarations.children) {
    if (declaration.type !== 'Declaration' || declaration.value.type !== 'Raw') continue;
    const name = declaration.property.toLowerCase();
    if (!SVG_INLINE_PAINT_ATTRS.has(name)) continue;
    const important = declaration.important === true ||
      (typeof declaration.important === 'string' && declaration.important.toLowerCase() === 'important');
    if ((declaration.important && !important) || (!important && properties.get(name)?.important)) continue;
    const value = declaration.value.value.trim();
    if (!value || /\\|\/\*/.test(value) || safeValue(name, value, false) === null) continue;
    let supported = true;
    if (value.includes('(')) {
      tokenize(value, (type, start, end) => {
        if (type === tokenTypes.Url ||
            (type === tokenTypes.Function && !SVG_COLOR_FUNCTIONS.has(value.slice(start, end).toLowerCase()))) supported = false;
      });
    }
    if (supported && lexer.matchProperty(name, value).matched) properties.set(name, { value, important });
  }
  return properties;
}

const EMBEDDED_ICON_TAGS = {
  svg: true, g: true, title: true, desc: true, path: true,
  rect: true, circle: true, ellipse: true, line: true, polyline: true, polygon: true,
};
const IMAGE_PLACEMENT = ['x', 'y', 'width', 'height', 'preserveAspectRatio'] as const;
const IMAGE_GROUP_ATTRS = ['transform', 'opacity', 'display', 'visibility', 'clip-path', 'mask', 'filter'] as const;
const EMBEDDED_ICON_DEFAULTS = { fill: 'black', stroke: 'none', color: 'black', 'fill-opacity': '1', 'stroke-opacity': '1' };

function inlineSvgIcon(attrs: Record<string, string>, href = ''): string | null {
  const prefix = 'data:image/svg+xml;base64,';
  if (!href.startsWith(prefix) || href.length > 65_536) return null;
  const payload = href.slice(prefix.length);
  if (!/^[a-zA-Z0-9+/]+={0,2}$/.test(payload)) return null;
  // An SVG loaded as an image uses the embedding element's viewport and clips to it.
  const placement: Record<string, string> = { x: '0', y: '0', preserveAspectRatio: 'xMidYMid meet', overflow: 'hidden' };
  for (const key of IMAGE_PLACEMENT) {
    const value = attrs[key];
    if (value !== undefined && safeValue(key.toLowerCase(), value, false) !== null) placement[key] = value;
  }
  if (!placement.width || !placement.height) return null;
  const icon = sanitizeSvgMarkup(td.decode(Buffer.from(payload, 'base64')), placement);
  if (icon === null) return null;
  let groupAttrs = '';
  for (const key of IMAGE_GROUP_ATTRS) {
    const raw = attrs[key];
    if (raw === undefined) continue;
    const value = safeValue(key, raw);
    if (value !== null) groupAttrs += ` ${key}="${esc(value)}"`;
  }
  return groupAttrs ? `<g${groupAttrs}>${icon}</g>` : icon;
}

/**
 * Whitelist-based SVG sanitizer (static shapes, text, gradients, masks, simple filters).
 * Returns null if the document is not an SVG root or nothing survives.
 */
export function sanitizeSvg(input: Uint8Array): Uint8Array | null {
  const clean = sanitizeSvgMarkup(td.decode(input));
  return clean === null ? null : new TextEncoder().encode(clean + '\n');
}

function sanitizeSvgMarkup(text: string, placement?: Record<string, string>): string | null {
  const src = text.replace(/^﻿/, '');
  if (/<!ENTITY/i.test(src)) return null;
  const out: string[] = [];
  const stack: { tag: string; prefixes: ReadonlySet<string> }[] = [];
  const emptyPrefixes = new Set<string>();
  let skip = 0;
  let sawRoot = false;
  let rootOk = false;
  const parser = new Parser(
    {
      onopentag(rawName, attribs) {
        const name = rawName.toLowerCase();
        if (skip) return void skip++;
        if (!sawRoot) {
          sawRoot = true;
          rootOk = name === 'svg';
        } else if (placement && stack.length === 0) {
          rootOk = false;
          skip = 1;
          return;
        }
        const prefixes = xlinkPrefixes(attribs, stack.at(-1)?.prefixes ?? emptyPrefixes);
        if (name === 'image' && stack.length > 0 && !placement) {
          const icon = inlineSvgIcon(attribs, svgHref(attribs, prefixes));
          if (icon !== null) out.push(icon);
          skip = 1;
          return;
        }
        const isLink = name === 'a';
        if (placement ? !Object.hasOwn(EMBEDDED_ICON_TAGS, name) : !isLink && (SVG_DROP.has(name) || !SVG_TAGS.has(name))) {
          skip = 1;
          return;
        }
        // Preserve styling and drawable children without keeping the SVG link.
        const tag = isLink ? 'g' : (SVG_CASE[name] ?? name);
        let s = `<${tag}`;
        const seen = new Set<string>();
        const paint = inlinePaint(attribs.style);
        if (!placement && SVG_REFERENCE_TAGS.has(name)) {
          const href = svgHref(attribs, prefixes);
          const local = href === undefined ? null : safeValue('href', href);
          if (local !== null) s += ` href="${esc(local)}"`;
        }
        if (stack.length === 0 && name === 'svg') {
          s += ' xmlns="http://www.w3.org/2000/svg"';
          seen.add('xmlns');
          if (placement) {
            for (const [key, value] of Object.entries(placement)) {
              s += ` ${key}="${esc(value)}"`;
              seen.add(key.toLowerCase());
            }
          }
        }
        for (const [rawAttr, value] of Object.entries(attribs)) {
          const a = rawAttr.toLowerCase();
          if (!SVG_ATTRS.has(a) || seen.has(a) || a.startsWith('on')) continue;
          if (paint?.has(a)) continue;
          if (placement && a === 'id') continue;
          const v = safeValue(a, value, !placement);
          if (v === null) continue;
          seen.add(a);
          s += ` ${SVG_CASE[a] ?? a}="${esc(v)}"`;
        }
        if (paint) {
          for (const [key, { value }] of paint) {
            seen.add(key);
            s += ` ${key}="${esc(value)}"`;
          }
        }
        if (placement && stack.length === 0) {
          for (const [key, value] of Object.entries(EMBEDDED_ICON_DEFAULTS)) {
            if (!seen.has(key)) s += ` ${key}="${value}"`;
          }
        }
        out.push(s + '>');
        stack.push({ tag, prefixes });
      },
      onclosetag() {
        if (skip) return void skip--;
        const t = stack.pop();
        if (t) out.push(`</${t.tag}>`);
      },
      ontext(text) {
        if (!skip && stack.length) out.push(esc(text));
      },
    },
    { xmlMode: true, decodeEntities: true, recognizeCDATA: false },
  );
  parser.write(src);
  parser.end();
  while (stack.length) out.push(`</${stack.pop()!.tag}>`);
  if (!rootOk || out.length === 0) return null;
  return out.join('');
}
