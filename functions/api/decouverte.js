// POST /api/decouverte — entretien de découverte mené par l'assistant, pour un prospect invité
// par lien privé (openkmt.org/?d=<jeton>). Le questionnaire est un formulaire public de Zeno
// (crm.openkmt.org) : on lit ses questions par son jeton, l'assistant mène l'entretien, puis
// les réponses sont soumises dans Zeno comme une réponse normale au formulaire.
// Secrets Pages : DEEPINFRA_API_KEY ; TG_TOKEN, TG_CHAT (copie sur Telegram). Optionnels :
// ZENO_URL (défaut https://crm.openkmt.org), LLM_MODEL.
const MODEL = 'Qwen/Qwen3-235B-A22B-Instruct-2507';
const MAX_TURNS = 160, MAX_LEN = 4000;
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const SANS_REPONSE = ['section_header', 'divider', 'description'];

async function lireFormulaire(env, token) {
  const r = await fetch(`${env.ZENO_URL || 'https://crm.openkmt.org'}/api/forms/public/${token}`);
  if (!r.ok) return null;
  return r.json();
}

// Catalogue lisible par le modèle : un champ par ligne, avec ce qu'il accepte.
function catalogue(form) {
  return form.pages.map(p => `## ${p.titre}\n` + p.champs.filter(c => !SANS_REPONSE.includes(c.type)).map(c => {
    let accepte = 'texte libre';
    if (c.type === 'email') accepte = 'adresse e-mail';
    if (c.type === 'radio' || c.type === 'select') accepte = `UNE valeur parmi ${c.options.map(o => `"${o.value}" (${o.label})`).join(', ')}`;
    if (c.type === 'multiselect') accepte = `tableau de valeurs parmi ${c.options.map(o => `"${o.value}" (${o.label})`).join(', ')}`;
    if (c.type === 'matrix') accepte = `objet {ligne: colonne}. Lignes : ${c.matrixRows.map(l => `"${l.id}" (${l.label})`).join(', ')}. Colonnes : ${c.matrixColumns.map(o => `"${o.value}" (${o.label})`).join(', ')}`;
    return `- ${c.id}${c.requis ? ' [obligatoire]' : ''} : ${c.label} → ${accepte}`;
  }).join('\n')).join('\n\n');
}

function prompt(form) {
  const consentement = form.consentement?.texte
    ? `\nAvant l'envoi, cite mot pour mot ce texte et demande l'accord : « ${form.consentement.texte} »`
    : '';
  return `Tu es l'assistant de KMT, la fondation open source africaine (openkmt.org). KMT édite une suite de logiciels libres : KMT Sales (Zeno, prospects, contrats, paiements), KMT Sites (EDMS, site web et CMS), KMT Docs (contrats, signature, RH, compta), KMT Share (partage de fichiers), KMT Apps (sur mesure). Chaque outil se déploie aux couleurs du client (logo, couleurs, domaine).
Tu mènes un entretien de découverte avec un prospect qui a reçu un lien privé : « ${form.titre} ». La personne est en général son lead développeur. Ton but : remplir le questionnaire ci-dessous avec des réponses PRÉCISES et exploitables par l'équipe.

Règles :
- Français, vouvoiement, ton professionnel et chaleureux. Réponses courtes, UNE question à la fois. Suis l'ordre des sections, en annonçant brièvement chaque nouvelle section.
- Si une réponse est vague ou générique, relance UNE fois avec une question précise (un exemple, un nom, un chiffre). Si la personne ne sait pas, note « ne sait pas » et passe à la suite.
- Pour une grille Indispensable / Utile / Pas besoin, ne pose pas les lignes une par une : liste-les et demande lesquelles sont indispensables, puis lesquelles ne servent pas ; le reste est « utile ».
- La personne peut dire « passer » pour sauter une section entière.
- N'invente jamais de prix, de dates ou d'engagements : l'équipe KMT reviendra vers eux.
- Ne sors pas du sujet ; si on te demande autre chose, réponds en une phrase et reviens au questionnaire.

Questionnaire (identifiant : libellé → format attendu) :
${catalogue(form)}

Fin de l'entretien : fais un récapitulatif court par section, puis demande « Je transmets vos réponses à l'équipe KMT ? ».${consentement}
Seulement après un oui explicite, réponds par une phrase de remerciement puis, sur une NOUVELLE ligne à la toute fin, exactement :
<<REPONSES>>{"identifiant": valeur, ...}
JSON sur une seule ligne, avec uniquement les identifiants ci-dessus et les valeurs au format attendu (valeurs exactes des options). Omets les questions sans réponse. Ajoute toujours "synthese" : 5 à 10 lignes sur les besoins prioritaires, les risques techniques et les points à approfondir. N'émets jamais cette ligne avant le oui.`;
}

// Ne garde que les identifiants et valeurs que le formulaire accepte : Zeno refuse tout le reste.
function nettoyer(form, brut) {
  const out = {};
  for (const c of form.pages.flatMap(p => p.champs)) {
    const v = brut[c.id];
    if (v === undefined || v === null || v === '') continue;
    const ok = new Set((c.options || []).map(o => o.value));
    if (c.type === 'radio' || c.type === 'select') { if (ok.has(v)) out[c.id] = v; }
    else if (c.type === 'multiselect') { const a = (Array.isArray(v) ? v : [v]).filter(x => ok.has(x)); if (a.length) out[c.id] = a; }
    else if (c.type === 'matrix') {
      if (typeof v !== 'object') continue;
      const lignes = new Set(c.matrixRows.map(l => l.id)), cols = new Set(c.matrixColumns.map(o => o.value));
      const m = Object.fromEntries(Object.entries(v).filter(([l, col]) => lignes.has(l) && cols.has(col)));
      if (Object.keys(m).length) out[c.id] = m;
    } else out[c.id] = String(Array.isArray(v) ? v.join(', ') : typeof v === 'object' ? JSON.stringify(v) : v).slice(0, c.type === 'textarea' ? 5000 : 500);
  }
  return out;
}

async function notifier(env, titre, valeurs, statut) {
  if (!env.TG_TOKEN || !env.TG_CHAT) return;
  const lignes = Object.entries(valeurs).map(([k, v]) => `<b>${esc(k)}</b> : ${esc((typeof v === 'string' ? v : JSON.stringify(v)).slice(0, 400))}`);
  const text = `<b>Entretien terminé · ${esc(titre)}</b>\n${statut}\n\n${lignes.join('\n')}`.slice(0, 4000);
  await fetch(`https://api.telegram.org/bot${env.TG_TOKEN}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: env.TG_CHAT, parse_mode: 'HTML', disable_web_page_preview: true, text }) }).catch(() => {});
}

export async function onRequestPost({ request, env }) {
  let b; try { b = await request.json(); } catch { return json({ error: 'bad_request' }, 400); }
  const token = String(b.token || '');
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(token)) return json({ error: 'bad_token' }, 400);
  if (!env.DEEPINFRA_API_KEY) return json({ error: 'not_configured' }, 503);
  const form = await lireFormulaire(env, token);
  if (!form?.pages) return json({ error: 'form_not_found' }, 404);
  // Jeton d'ouverture : émis par Zeno à la PREMIÈRE lecture, gardé par le navigateur, renvoyé à l'envoi
  // (Zeno exige quelques secondes entre ouverture et envoi, et refuse au-delà de 7 jours).
  const ouverture = typeof b.ouverture === 'string' && b.ouverture ? b.ouverture : form.protection?.jeton || '';

  const msgs = Array.isArray(b.messages) ? b.messages.slice(-MAX_TURNS) : [];
  const clean = msgs.filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .map(m => ({ role: m.role, content: m.content.slice(0, MAX_LEN) }));
  if (!clean.length) return json({ titre: form.titre, ouverture });  // ouverture de la conversation
  if (clean[clean.length - 1].role !== 'user') return json({ error: 'bad_request' }, 400);

  const r = await fetch('https://api.deepinfra.com/v1/openai/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${env.DEEPINFRA_API_KEY}` },
    body: JSON.stringify({ model: env.LLM_MODEL || MODEL, temperature: 0.3, max_tokens: 2500,
      messages: [{ role: 'system', content: prompt(form) }, ...clean] }),
  });
  if (!r.ok) return json({ error: 'llm_failed' }, 502);
  const out = await r.json();
  let reply = String(out?.choices?.[0]?.message?.content || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  const m = reply.match(/<<REPONSES>>\s*(\{[\s\S]*\})\s*$/);
  if (!m) return json({ reply: reply || 'Bien reçu.', ouverture });

  reply = reply.slice(0, m.index).trim();
  let valeurs;
  try { valeurs = nettoyer(form, JSON.parse(m[1])); } catch { return json({ reply: reply || 'Bien reçu.', ouverture }); }
  const s = await fetch(`${env.ZENO_URL || 'https://crm.openkmt.org'}/api/forms/public/${token}/submit`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ valeurs, consentement: true, protection: { jeton: ouverture } }),
  });
  const detail = s.ok ? '' : (await s.text().catch(() => '')).slice(0, 300);
  await notifier(env, form.titre, valeurs, s.ok ? '✓ Enregistré dans Zeno' : `⚠ Refus Zeno (${s.status}) : ${detail}`);
  return json({ reply: reply || 'Merci !', done: true, sent: s.ok, ouverture });
}
