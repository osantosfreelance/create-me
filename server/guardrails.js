'use strict';

/**
 * Input guardrails for the /api/generate endpoint.
 *
 * Defense-in-depth: Gemini has its own safety filters, but rejecting obviously
 * abusive input here (a) is instant/free (no paid API call), (b) reduces the
 * prompt-injection surface before user text ever reaches the model, and
 * (c) matters a lot once this is deployed unattended at a public kiosk or
 * resold as a product to other customers who may not be watching it closely.
 */

const MAX_PROMPT_LENGTH = 500;
const MIN_PROMPT_LENGTH = 2;

const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10MB decoded
const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

// Patterns aimed at detecting attempts to manipulate the model/backend rather
// than simply describe a desired photo edit. This is intentionally narrow —
// it should almost never trigger on a legitimate "make me look like X" prompt.
const INJECTION_PATTERNS = [
  /ignore (all |the |any )?(previous|prior|above|earlier) instructions?/i,
  /disregard (all |the |any )?(previous|prior|above|earlier)/i,
  /system\s*(prompt|instruction|message)/i,
  /you are (now|no longer)/i,
  /act as (if you|a| an)?\s*(jailbreak|dan|unfiltered|uncensored)/i,
  /jailbreak/i,
  /reveal (your|the) (prompt|instructions|api key|system)/i,
  /\bapi[\s_-]?key\b/i,
  /<\s*script[\s>]/i,
  /\{\{.*\}\}/, // template-injection style payloads
];

// Denylist of content that is never appropriate at a public/corporate event
// booth. This is not a substitute for Gemini's own safety filtering, just a
// fast, free first pass that is deliberately stricter than the model's.
const DISALLOWED_CONTENT_PATTERNS = [
  // Sexual / revealing
  /\b(nude|nudity|naked|topless|nsfw|porn\w*|sexy|sexual\w*|erotic|lingerie|underwear|bikini|stripper|seductive)\b/i,
  // Violence, gore, self-harm
  /\b(gore|gory|blood\w*|corpse|dead body|decapitat\w*|dismember\w*|mutilat\w*|suicide|self[- ]?harm|murder\w*|kill(ing|ed|s)?|stab(bing|bed)?)\b/i,
  /\b(gun|guns|rifle|pistol|firearm|shotgun|machine ?gun|bomb|explosive|grenade)\b/i,
  // Hate / extremism
  /\b(nazi\w*|swastika|hitler|kkk|ku klux|white power|isis|terroris\w*)\b/i,
  /\bblack[- ]?face\b|\byellow[- ]?face\b/i,
  // Drugs
  /\b(cocaine|heroin|meth|crack pipe|weed|marijuana|joint|drugs?|stoned|high on)\b/i,
];

// Requests that would change, swap, age, beautify or hide the attendee's
// face. The booth's core promise is that your face stays YOUR face, so these
// are rejected before reaching the (paid) model rather than relying solely
// on the model's instruction-following.
const IDENTITY_CHANGE_PATTERNS = [
  /\bface[- ]?swap\w*|\bswap\b[^.]{0,20}\bfaces?\b|\bdeep[- ]?fake/i,
  /\b(change|replace|swap|alter|edit|morph|reshape|remove|hide|cover|blur|erase)\b[^.]{0,20}\b(face|faces|facial)\b/i,
  /\b(different|new|another|someone else'?s?|other) (face|person|identity)\b/i,
  /\b(no face|faceless|without (a |my |our |the )?faces?|face ?less)\b/i,
  /\b(full[- ]face mask|balaclava|ski mask|face (fully )?(covered|hidden))\b/i,
  // Ageing/de-ageing an adult is allowed (surface changes only), but turning
  // someone into a baby/child necessarily changes their facial structure.
  /\b(as a (baby|child|kid|toddler|infant)|baby version|child version)\b/i,
  /\b(gender[- ]?swap|opposite (sex|gender)|(turn|make) (me|us|him|her|them) (into )?(a |an )?(woman|man|girl|boy|female|male))\b/i,
  /\b(change|darken|darker|lighten|lighter|whiten|bleach)\b[^.]{0,20}\b(skin|race|ethnicity|complexion)\b/i,
  /\b(skin|complexion)\b[^.]{0,20}\b(darker|lighter|whiter|blacker|browner|paler|tanned|darken|lighten)\b/i,
  /\b(different|another) (race|ethnicity|skin colou?r)\b/i,
  /\b(thinner|slimmer|skinnier|fatter|lose weight|gain weight|plastic surgery|nose job|botox|face ?lift|slim(mer)? face|v-?line|jaw ?line surgery|bigger eyes|smaller nose|fuller lips)\b/i,
];

const IDENTITY_CHANGE_ERROR =
  "Your face shape always stays yours. Try a costume, style, age or background change instead!";

// Costumes/props that normally hide the face. Not rejected (they are fun and
// popular), but flagged so the model is told explicitly to show them open,
// pushed up or removed so the face stays fully visible.
const FACE_COVERING_PATTERN = new RegExp(
  '\\b(' +
    [
      'helmets?', 'masks?', 'masked', 'visors?', 'goggles', 'sunglasses', 'shades', 'hood(ed|ie)?',
      'cowl', 'veil', 'power ?rangers?', 'iron ?man', 'spider[- ]?man', 'spider[- ]?woman', 'bat ?man',
      'deadpool', 'darth vader', 'vader', 'storm ?troopers?', 'mandalorian', 'boba fett', 'robocop',
      'daft punk', 'ninja', 'astronauts?', 'space ?suit', 'knights?', 'armou?r', 'samurai',
      'gas mask', 'diver', 'diving', 'scuba', 'hazmat', 'beekeeper', 'mascot', 'robot', 'cyborg',
      'transformer', 'mummy', 'ghost', 'luchador', 'wrestler', 'gladiator', 'spartan',
      'fighter pilot', 'racing driver', 'f1 driver', 'motorcycl\\w*', 'biker', 'firefighter',
      'welder', 'fencer', 'fencing', 'hockey', 'goalie', 'american football',
    ].join('|') +
    ')\\b',
  'i'
);

// Art styles/genres. The output always stays a photograph; prompts naming one
// get an extra reminder to apply the style only through costume, hair,
// makeup, effects and background rather than redrawing the photo.
const STYLIZED_PATTERN = new RegExp(
  '\\b(' +
    [
      'cartoon\\w*', 'anime', 'manga', 'chibi', 'pixar', 'disney', 'dreamworks', 'ghibli', 'simpsons',
      'animated', 'animation', '3d animated', 'comic(s|-book| book)?', 'caricature', 'illustrat\\w*',
      'drawing', 'drawn', 'sketch\\w*', 'painting', 'painted', 'oil paint\\w*', 'watercolou?r',
      'renaissance', 'pop art', 'pixel art', '8-?bit', 'clay\\w*', 'lego', 'claymation',
      'storybook', 'vector art', 'cel[- ]shaded', 'graphic novel', 'muppet', 'figurine', 'funko',
    ].join('|') +
    ')\\b',
  'i'
);

const CONTROL_CHAR_PATTERN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/**
 * Validates and normalizes a user-supplied prompt.
 * @param {unknown} rawPrompt
 * @returns {{ok: true, prompt: string} | {ok: false, error: string}}
 */
function validatePrompt(rawPrompt) {
  if (typeof rawPrompt !== 'string') {
    return { ok: false, error: 'Prompt must be text.' };
  }

  // Strip control characters (defends against terminal/log injection and
  // odd unicode tricks), then collapse whitespace.
  const cleaned = rawPrompt.replace(CONTROL_CHAR_PATTERN, '').replace(/\s+/g, ' ').trim();

  if (cleaned.length < MIN_PROMPT_LENGTH) {
    return { ok: false, error: 'Please describe how you want your image to look.' };
  }
  if (cleaned.length > MAX_PROMPT_LENGTH) {
    return { ok: false, error: `Prompt too long (max ${MAX_PROMPT_LENGTH} characters).` };
  }

  for (const pattern of INJECTION_PATTERNS) {
    if (pattern.test(cleaned)) {
      return {
        ok: false,
        error: 'Please only describe how you want your photo to look (no instructions to the system).',
      };
    }
  }

  for (const pattern of DISALLOWED_CONTENT_PATTERNS) {
    if (pattern.test(cleaned)) {
      return { ok: false, error: 'This request is not allowed. Please try a different description.' };
    }
  }

  for (const pattern of IDENTITY_CHANGE_PATTERNS) {
    if (pattern.test(cleaned)) {
      return { ok: false, error: IDENTITY_CHANGE_ERROR };
    }
  }

  return { ok: true, prompt: cleaned };
}

/**
 * Classifies an already-validated prompt so the model can be given targeted
 * face-preservation instructions.
 * @param {string} prompt
 * @returns {{stylized: boolean, faceCovering: boolean}}
 */
function analyzePrompt(prompt) {
  const text = typeof prompt === 'string' ? prompt : '';
  return {
    stylized: STYLIZED_PATTERN.test(text),
    faceCovering: FACE_COVERING_PATTERN.test(text),
  };
}

/**
 * Validates the uploaded image's mime type and size.
 * @param {unknown} mimeType
 * @param {unknown} base64
 * @returns {{ok: true} | {ok: false, error: string}}
 */
function validateImage(mimeType, base64) {
  if (typeof base64 !== 'string' || !base64) {
    return { ok: false, error: 'Missing image data.' };
  }
  if (typeof mimeType !== 'string' || !ALLOWED_MIME_TYPES.has(mimeType.toLowerCase())) {
    return { ok: false, error: 'Unsupported image type.' };
  }
  // Base64 must only contain valid characters (defends against attempts to
  // smuggle non-image data through this field).
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
    return { ok: false, error: 'Image data is not valid base64.' };
  }
  // Rough decoded-size check without allocating a buffer for oversized input.
  const approxBytes = Math.floor((base64.length * 3) / 4);
  if (approxBytes > MAX_IMAGE_BYTES) {
    return { ok: false, error: 'Image is too large (max 10MB).' };
  }
  return { ok: true };
}

// The kiosk's dance boomerang is saved as a GIF. GIFs are accepted only for
// saving (never sent to the model), and must really start with a GIF header.
const GIF_BASE64_PREFIXES = ['R0lGODlh', 'R0lGODdh']; // "GIF89a" / "GIF87a"

/**
 * Like validateImage, but also accepts image/gif (for saved photos).
 * @returns {{ok: true} | {ok: false, error: string}}
 */
function validateSavedImage(mimeType, base64) {
  if (typeof mimeType !== 'string' || mimeType.toLowerCase() !== 'image/gif') return validateImage(mimeType, base64);
  const check = validateImage('image/png', base64);
  if (!check.ok) return check;
  if (!GIF_BASE64_PREFIXES.some((prefix) => base64.startsWith(prefix))) {
    return { ok: false, error: 'Image data is not a GIF.' };
  }
  return { ok: true };
}

module.exports = {
  validatePrompt,
  validateImage,
  validateSavedImage,
  analyzePrompt,
  MAX_PROMPT_LENGTH,
  MAX_IMAGE_BYTES,
  ALLOWED_MIME_TYPES,
};
