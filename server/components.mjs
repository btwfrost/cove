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

const MODAL_STYLES = new Set(['short', 'paragraph']);
const MODAL_STYLE_NUMBERS = { 1: 'short', 2: 'paragraph' };

function modalInt(value, fallback, max) {
  if (value === undefined || value === null) return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0 || number > max) return null;
  return number;
}

/** Validates a modal response: title, customId and up to 5 text inputs. */
export function sanitizeModal(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { error: 'A modal must be an object with a customId, title and components.' };
  }
  const customId = cleanText(input.customId ?? input.custom_id, 100);
  if (!customId) return { error: 'Give the modal a customId of 1 to 100 characters.' };
  const title = cleanText(input.title, 45);
  if (!title) return { error: 'Give the modal a title of 1 to 45 characters.' };
  const rawRows = input.components;
  if (!Array.isArray(rawRows) || rawRows.length === 0 || rawRows.length > MAX_ROWS) {
    return { error: `A modal needs 1 to ${MAX_ROWS} component rows.` };
  }
  const seen = new Set();
  const rows = [];
  let inputs = 0;
  for (const rawRow of rawRows) {
    const rawItems = Array.isArray(rawRow?.components) ? rawRow.components : [rawRow];
    if (rawItems.length !== 1) {
      return { error: 'Each modal row holds one text input.' };
    }
    const item = rawItems[0];
    if (!item || typeof item !== 'object') return { error: 'Each modal row holds one text input.' };
    if (item.type !== undefined && item.type !== 'text' && item.type !== 4) {
      return { error: 'A modal only accepts text inputs.' };
    }
    inputs += 1;
    if (inputs > 5) return { error: 'A modal can hold up to 5 text inputs.' };
    const inputId = cleanText(item.customId ?? item.custom_id, 100);
    if (!inputId) return { error: 'Give every text input a customId of 1 to 100 characters.' };
    if (seen.has(inputId)) return { error: `The customId "${inputId}" is used twice.` };
    seen.add(inputId);
    const label = cleanText(item.label, 45);
    if (!label) return { error: 'Give every text input a label of 1 to 45 characters.' };
    const styleIn = typeof item.style === 'number' ? MODAL_STYLE_NUMBERS[item.style] : item.style;
    const style = styleIn === undefined || styleIn === null || styleIn === '' ? 'short' : styleIn;
    if (!MODAL_STYLES.has(style)) return { error: 'Use a text input style: short or paragraph.' };
    const placeholder = cleanText(item.placeholder, 100);
    const value = cleanText(item.value, 4000);
    const required = item.required === undefined ? true : Boolean(item.required);
    const minLength = modalInt(item.minLength, 0, 4000);
    if (minLength === null) return { error: 'minLength must be a whole number from 0 to 4000.' };
    const maxLength = modalInt(item.maxLength, 4000, 4000);
    if (maxLength === null || maxLength < 1) {
      return { error: 'maxLength must be a whole number from 1 to 4000.' };
    }
    if (minLength > maxLength) return { error: 'minLength cannot be more than maxLength.' };
    if (value.length > maxLength) return { error: `The starting value for "${label}" is too long.` };
    rows.push({
      components: [{
        type: 'text',
        customId: inputId,
        label,
        style,
        placeholder,
        value,
        required,
        minLength,
        maxLength,
      }],
    });
  }
  return { modal: { customId, title, components: rows } };
}
