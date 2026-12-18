import crypto from 'node:crypto';
import { all, one, run, tx } from '../../db.mjs';
import { guildAccess } from '../../perms.mjs';
import { adminNeedsTwoFactor } from './shared.mjs';
import { sendToUsers } from '../../hub.mjs';

const MAX_RULES = 20;
const MAX_RULE_TITLE = 80;
const MAX_RULE_BODY = 200;
const MAX_QUESTIONS = 5;
const MAX_PROMPT = 120;
const MAX_OPTIONS = 6;
const MAX_OPTION = 60;

function cleanText(value, max) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function ruleView(row) {
  return { id: row.id, title: row.title, description: row.description ?? '' };
}

function questionView(row) {
  let options = row.options;
  if (!Array.isArray(options)) {
    try {
      options = JSON.parse(String(options ?? '[]'));
    } catch {
      options = [];
    }
  }
  return {
    id: row.id,
    prompt: row.prompt,
    options: Array.isArray(options) ? options.map(String) : [],
  };
}

async function loadRules(guildId) {
  const rows = await all(
    'SELECT id, title, description FROM guild_rules WHERE guild_id = $1 ORDER BY position, created_at',
    [guildId],
  );
  return rows.map(ruleView);
}

async function loadQuestions(guildId) {
  const rows = await all(
    'SELECT id, prompt, options FROM guild_onboarding_questions WHERE guild_id = $1 ORDER BY position, created_at',
    [guildId],
  );
  return rows.map(questionView);
}

/** Tell every plain member whether they must accept the rules right now. */
async function notifyScreening(guildId) {
  const rows = await all(
    `SELECT m.user_id,
            (g.screening_enabled AND NOT EXISTS (
              SELECT 1 FROM guild_rule_acceptances a
               WHERE a.guild_id = g.id AND a.user_id = m.user_id
            )) AS required
       FROM guild_members m
       JOIN guilds g ON g.id = m.guild_id
      WHERE m.guild_id = $1 AND m.role = 'member'`,
    [guildId],
  );
  const need = rows.filter((row) => row.required).map((row) => row.user_id);
  const free = rows.filter((row) => !row.required).map((row) => row.user_id);
  if (need.length) sendToUsers(need, { type: 'guild:screening', guildId, screeningRequired: true });
  if (free.length) sendToUsers(free, { type: 'guild:screening', guildId, screeningRequired: false });
}

/** Server rules, join questions and membership screening acceptance. */
export function addGuildOnboardingRoutes(router, deps) {
  const { requireAuth, fail, rateLimit, now, membership, auditLog } = deps;

  async function manager(guildId, user, res) {
    const access = await guildAccess(guildId, user.id, 'manageGuild');
    if (!access.ok) {
      fail(res, access.status, access.error);
      return null;
    }
    const blocked = await adminNeedsTwoFactor(guildId, access, user);
    if (blocked) {
      fail(res, 403, blocked);
      return null;
    }
    return access;
  }

  // Members read the rules they must accept. Managers read the same page to
  // edit the rules and questions.
  router.get('/guilds/:guildId/onboarding', requireAuth, async (req, res) => {
    const guild = await one('SELECT id, screening_enabled FROM guilds WHERE id = $1', [
      req.params.guildId,
    ]);
    if (!guild) return fail(res, 404, 'Server not found.');
    const mine = await membership(guild.id, req.user.id);
    if (!mine) return fail(res, 404, 'Server not found.');
    const [rules, questions, accepted, answerRows] = await Promise.all([
      loadRules(guild.id),
      loadQuestions(guild.id),
      one('SELECT accepted_at FROM guild_rule_acceptances WHERE guild_id = $1 AND user_id = $2', [
        guild.id,
        req.user.id,
      ]),
      all(
        'SELECT question_id, option_index FROM guild_onboarding_answers WHERE guild_id = $1 AND user_id = $2',
        [guild.id, req.user.id],
      ),
    ]);
    const answers = {};
    for (const row of answerRows) answers[row.question_id] = Number(row.option_index);
    res.json({
      screeningEnabled: Boolean(guild.screening_enabled),
      rules,
      questions,
      accepted: Boolean(accepted),
      answers,
    });
  });

  router.put('/guilds/:guildId/onboarding/rules', requireAuth, async (req, res) => {
    const access = await manager(req.params.guildId, req.user, res);
    if (!access) return;
    const input = Array.isArray(req.body?.rules) ? req.body.rules : null;
    if (!input || input.length > MAX_RULES) {
      return fail(res, 400, `A server can list up to ${MAX_RULES} rules.`);
    }
    const rules = [];
    for (const [index, item] of input.entries()) {
      const title = cleanText(item?.title, MAX_RULE_TITLE);
      if (title.length < 1) return fail(res, 400, `Rule ${index + 1} needs a short title.`);
      rules.push({
        id: crypto.randomUUID(),
        title,
        description: cleanText(item?.description, MAX_RULE_BODY),
      });
    }
    if (rules.length === 0) {
      const guild = await one('SELECT screening_enabled FROM guilds WHERE id = $1', [
        req.params.guildId,
      ]);
      if (guild?.screening_enabled) {
        return fail(res, 400, 'Add at least one rule, or turn off membership screening first.');
      }
    }
    const stamp = now();
    await tx(async (client) => {
      // Lock the server row so a member acceptance cannot race this change.
      await client.query('SELECT id FROM guilds WHERE id = $1 FOR UPDATE', [req.params.guildId]);
      await client.query('DELETE FROM guild_rules WHERE guild_id = $1', [req.params.guildId]);
      for (const [index, rule] of rules.entries()) {
        await client.query(
          `INSERT INTO guild_rules (id, guild_id, title, description, position, created_at)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [rule.id, req.params.guildId, rule.title, rule.description, index, stamp],
        );
      }
      // New rules mean everyone reads and accepts them again.
      await client.query('DELETE FROM guild_rule_acceptances WHERE guild_id = $1', [
        req.params.guildId,
      ]);
    });
    await auditLog(
      req.params.guildId,
      req.user.id,
      'onboarding_rules',
      req.params.guildId,
      `${rules.length} rules`,
    );
    await notifyScreening(req.params.guildId);
    res.json({ rules });
  });

  router.put('/guilds/:guildId/onboarding/questions', requireAuth, async (req, res) => {
    const access = await manager(req.params.guildId, req.user, res);
    if (!access) return;
    const input = Array.isArray(req.body?.questions) ? req.body.questions : null;
    if (!input || input.length > MAX_QUESTIONS) {
      return fail(res, 400, `A server can ask up to ${MAX_QUESTIONS} questions.`);
    }
    const questions = [];
    for (const [index, item] of input.entries()) {
      const prompt = cleanText(item?.prompt, MAX_PROMPT);
      if (prompt.length < 1) return fail(res, 400, `Question ${index + 1} needs a prompt.`);
      const rawOptions = Array.isArray(item?.options) ? item.options : [];
      const options = rawOptions.map((option) => cleanText(option, MAX_OPTION)).filter(Boolean);
      if (options.length < 2 || options.length > MAX_OPTIONS) {
        return fail(res, 400, `Question ${index + 1} needs 2 to ${MAX_OPTIONS} answers.`);
      }
      if (new Set(options.map((option) => option.toLowerCase())).size !== options.length) {
        return fail(res, 400, `Question ${index + 1} has the same answer twice.`);
      }
      questions.push({ id: crypto.randomUUID(), prompt, options });
    }
    const stamp = now();
    await tx(async (client) => {
      await client.query('SELECT id FROM guilds WHERE id = $1 FOR UPDATE', [req.params.guildId]);
      await client.query('DELETE FROM guild_onboarding_answers WHERE guild_id = $1', [
        req.params.guildId,
      ]);
      await client.query('DELETE FROM guild_onboarding_questions WHERE guild_id = $1', [
        req.params.guildId,
      ]);
      for (const [index, question] of questions.entries()) {
        await client.query(
          `INSERT INTO guild_onboarding_questions (id, guild_id, prompt, options, position, created_at)
           VALUES ($1, $2, $3, $4::jsonb, $5, $6)`,
          [
            question.id,
            req.params.guildId,
            question.prompt,
            JSON.stringify(question.options),
            index,
            stamp,
          ],
        );
      }
      // Fresh questions come with fresh answers, so everyone accepts again.
      await client.query('DELETE FROM guild_rule_acceptances WHERE guild_id = $1', [
        req.params.guildId,
      ]);
    });
    await auditLog(
      req.params.guildId,
      req.user.id,
      'onboarding_questions',
      req.params.guildId,
      `${questions.length} questions`,
    );
    await notifyScreening(req.params.guildId);
    res.json({ questions });
  });

  router.patch('/guilds/:guildId/onboarding', requireAuth, async (req, res) => {
    const access = await manager(req.params.guildId, req.user, res);
    if (!access) return;
    const wants = req.body?.screeningEnabled;
    if (typeof wants !== 'boolean') return fail(res, 400, 'Say whether screening is on or off.');
    if (wants) {
      const count = await one('SELECT count(*)::int AS n FROM guild_rules WHERE guild_id = $1', [
        req.params.guildId,
      ]);
      if ((count?.n ?? 0) < 1) {
        return fail(res, 400, 'Add at least one rule before you turn on membership screening.');
      }
    }
    await tx(async (client) => {
      await client.query('SELECT id FROM guilds WHERE id = $1 FOR UPDATE', [req.params.guildId]);
      await client.query('UPDATE guilds SET screening_enabled = $1 WHERE id = $2', [
        wants,
        req.params.guildId,
      ]);
    });
    await auditLog(
      req.params.guildId,
      req.user.id,
      'onboarding_settings',
      req.params.guildId,
      wants ? 'Membership screening on' : 'Membership screening off',
    );
    await notifyScreening(req.params.guildId);
    res.json({ screeningEnabled: wants });
  });

  router.post('/guilds/:guildId/onboarding/accept', requireAuth, async (req, res) => {
    if (!rateLimit(`onboarding:${req.user.id}`, 10, 60_000)) {
      return fail(res, 429, 'Too many tries. Wait a moment.');
    }
    const guildId = req.params.guildId;
    const guild = await one('SELECT id, screening_enabled FROM guilds WHERE id = $1', [guildId]);
    const mine = guild ? await membership(guildId, req.user.id) : null;
    if (!guild || !mine) return fail(res, 404, 'Server not found.');
    if (!guild.screening_enabled) return res.json({ ok: true, accepted: true });
    const [rules, questions] = await Promise.all([loadRules(guildId), loadQuestions(guildId)]);
    if (rules.length === 0) return fail(res, 400, 'This server has no rules to accept yet.');

    const rawAnswers = Array.isArray(req.body?.answers) ? req.body.answers : [];
    const byQuestion = new Map();
    for (const answer of rawAnswers) {
      const questionId = String(answer?.questionId ?? '');
      if (questionId) byQuestion.set(questionId, Number(answer?.optionIndex));
    }
    const answers = [];
    for (const question of questions) {
      if (!byQuestion.has(question.id)) {
        return fail(res, 400, 'Answer every question to continue.');
      }
      const choice = byQuestion.get(question.id);
      if (!Number.isInteger(choice) || choice < 0 || choice >= question.options.length) {
        return fail(res, 400, 'Pick one of the listed answers.');
      }
      answers.push({ questionId: question.id, optionIndex: choice });
    }

    const stamp = now();
    let stale = false;
    await tx(async (client) => {
      await client.query('SELECT id FROM guilds WHERE id = $1 FOR UPDATE', [guildId]);
      const currentRules = await client.query(
        'SELECT id FROM guild_rules WHERE guild_id = $1 ORDER BY position, created_at',
        [guildId],
      );
      if (currentRules.rows.map((row) => row.id).join(',') !== rules.map((rule) => rule.id).join(',')) {
        stale = true;
        return;
      }
      const currentQuestions = await client.query(
        'SELECT id FROM guild_onboarding_questions WHERE guild_id = $1 ORDER BY position, created_at',
        [guildId],
      );
      if (
        currentQuestions.rows.map((row) => row.id).join(',') !==
        questions.map((question) => question.id).join(',')
      ) {
        stale = true;
        return;
      }
      await client.query(
        `INSERT INTO guild_rule_acceptances (guild_id, user_id, accepted_at)
         VALUES ($1, $2, $3)
         ON CONFLICT (guild_id, user_id) DO UPDATE SET accepted_at = EXCLUDED.accepted_at`,
        [guildId, req.user.id, stamp],
      );
      await client.query(
        'DELETE FROM guild_onboarding_answers WHERE guild_id = $1 AND user_id = $2',
        [guildId, req.user.id],
      );
      for (const answer of answers) {
        await client.query(
          `INSERT INTO guild_onboarding_answers (guild_id, user_id, question_id, option_index, answered_at)
           VALUES ($1, $2, $3, $4, $5)`,
          [guildId, req.user.id, answer.questionId, answer.optionIndex, stamp],
        );
      }
    });
    if (stale) return fail(res, 409, 'The server rules changed. Read them again.');
    await notifyScreening(guildId);
    res.json({ ok: true, accepted: true });
  });
}
