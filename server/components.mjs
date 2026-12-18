// Message components: action rows with buttons or one select menu.
// The API stores and returns a small, validated shape. The renderer only sees
// values that passed this filter, so a bot cannot send an unsafe link or a
// custom id that is too long.

const BUTTON_STYLES = new Set(['primary', 'secondary', 'success', 'danger', 'link']);
const BUTTON_STYLE_NUMBERS = { 1: 'primary', 2: 'secondary', 3: 'success', 4: 'danger', 5: 'link' };
const MAX_ROWS = 5;
const MAX_BUTTONS_PER_ROW = 5;
const MAX_SELECT_OPTIONS = 25;

function cleanText(value, max) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, max);
}

function safeLink(value) {
  const text = String(value ?? '').trim();
  if (!text || text.length > 512) return null;
  try {
    const url = new URL(text);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return url.toString();
  } catch {
    return null;
  }
}

function sanitizeButton(input, seen) {
  const styleIn = typeof input.style === 'number' ? BUTTON_STYLE_NUMBERS[input.style] : input.style;
  const style = BUTTON_STYLES.has(styleIn) ? styleIn : null;
  if (!style) return { error: 'Use a button style: primary, secondary, success, danger or link.' };
  const label = cleanText(input.label, 80);
  if (!label) return { error: 'Give every button a label of 1 to 80 characters.' };
  const button = { type: 'button', style, label, disabled: Boolean(input.disabled) };
  if (style === 'link') {
    const url = safeLink(input.url ?? input.link);
    if (!url) return { error: 'A link button needs an http or https address.' };
    button.url = url;
    return { button };
  }
  const customId = cleanText(input.customId ?? input.custom_id, 100);
  if (!customId) return { error: 'Give every button a customId of 1 to 100 characters.' };
  if (seen.has(customId)) return { error: `The customId "${customId}" is used twice.` };
  seen.add(customId);
  button.customId = customId;
  return { button };
}

function sanitizeSelect(input, seen) {
  const customId = cleanText(input.customId ?? input.custom_id, 100);
  if (!customId) return { error: 'Give the select a customId of 1 to 100 characters.' };
  if (seen.has(customId)) return { error: `The customId "${customId}" is used twice.` };
  seen.add(customId);
  const raw = Array.isArray(input.options) ? input.options : null;
  if (!raw || raw.length === 0 || raw.length > MAX_SELECT_OPTIONS) {
    return { error: `A select needs 1 to ${MAX_SELECT_OPTIONS} options.` };
  }
  const options = [];
  const values = new Set();
  for (const item of raw) {
    const label = cleanText(item?.label, 100);
    const value = cleanText(item?.value, 100);
    if (!label || !value) return { error: 'Every select option needs a label and a value.' };
    if (values.has(value)) return { error: `The select value "${value}" is listed twice.` };
    values.add(value);
    const option = { label, value };
    const description = cleanText(item?.description, 100);
    if (description) option.description = description;
    if (item?.default) option.default = true;
    options.push(option);
  }
  const minIn = input.minValues ?? input.min_values ?? 1;
  const maxIn = input.maxValues ?? input.max_values ?? 1;
  const minValues = Number(minIn);
  const maxValues = Number(maxIn);
  if (!Number.isInteger(minValues) || !Number.isInteger(maxValues)) {
    return { error: 'Select minValues and maxValues must be whole numbers.' };
  }
  if (minValues < 0 || maxValues < 1 || minValues > maxValues || maxValues > options.length) {
    return { error: 'Select minValues and maxValues do not fit the option count.' };
  }
  const select = {
    type: 'select',
    customId,
    options,
    minValues,
    maxValues,
    disabled: Boolean(input.disabled),
  };
  const placeholder = cleanText(input.placeholder, 150);
  if (placeholder) select.placeholder = placeholder;
  return { component: select };
}

/** Validates components for a message or an interaction response. */
export function sanitizeComponents(input) {
  if (input == null) return { components: [] };
  if (!Array.isArray(input)) return { error: 'Components must be a list of action rows.' };
  if (input.length > MAX_ROWS) return { error: `Use up to ${MAX_ROWS} component rows.` };
  const rows = [];
  const seen = new Set();
  for (const row of input) {
    const items = Array.isArray(row?.components) ? row.components : null;
    if (!items || items.length === 0 || items.length > MAX_BUTTONS_PER_ROW) {
      return { error: `Each row needs 1 to ${MAX_BUTTONS_PER_ROW} components.` };
    }
    const hasSelect = items.some((item) => item?.type === 'select' || item?.type === 3);
    if (hasSelect) {
      if (items.length !== 1) return { error: 'A select menu must be alone in its row.' };
      const parsed = sanitizeSelect(items[0], seen);
      if (parsed.error) return { error: parsed.error };
      rows.push({ components: [parsed.component] });
      continue;
    }
    const buttons = [];
    for (const item of items) {
      if (item?.type !== undefined && item.type !== 'button' && item.type !== 2) {
        return { error: 'A row holds buttons or one select menu.' };
      }
      const parsed = sanitizeButton(item ?? {}, seen);
      if (parsed.error) return { error: parsed.error };
      buttons.push(parsed.button);
    }
    rows.push({ components: buttons });
  }
  return { components: rows };
}

/** Reads the stored JSON column without trusting its shape. */
export function componentsFromRow(row) {
  const raw = row?.components;
  if (!raw) return [];
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  const result = sanitizeComponents(parsed);
  return result.error ? [] : result.components;
}

/** Finds one interactive component by customId. */
export function findComponent(components, customId) {
  for (const row of components ?? []) {
    for (const component of row.components ?? []) {
      if (component.customId && component.customId === customId) return component;
    }
  }
  return null;
}
