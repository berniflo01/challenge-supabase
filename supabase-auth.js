// ============================================================
// supabase-auth.js — connexion par nom + prénom + mot de passe
// ============================================================
// Clé publique (publishable) uniquement. Jamais la clé secrète ici.
const SUPABASE_URL = 'https://ecassuyydsignqzjouib.supabase.co';
const SUPABASE_KEY = 'sb_publishable_dRWtN7lHHYkCbUnWkrs1hg_zFL6gxQf';

const sb = supabase.createClient(SUPABASE_URL, SUPABASE_KEY);

// Renvoie { ok: true } ou { ok: false, raison }.
// Même message si le nom/prénom n'existent pas ou si le mot de passe est faux :
// on ne révèle pas qui est inscrit.
// Liste des joueurs pour le menu de connexion (noms et prénoms seulement, sans connexion).
async function listeJoueursConnexion() {
  const { data, error } = await sb.rpc('liste_joueurs_connexion');
  if (error) return { joueurs: [], erreur: error.message || 'erreur inconnue' };
  return { joueurs: data || [], erreur: null };
}

async function connecterJoueur(nom, prenom, motDePasse) {
  const { data: email, error: errEmail } = await sb.rpc('email_de_connexion', {
    p_nom: nom,
    p_prenom: prenom,
  });
  if (errEmail || !email) return { ok: false, raison: 'identifiants' };

  const { error } = await sb.auth.signInWithPassword({ email, password: motDePasse });
  if (error) return { ok: false, raison: 'identifiants' };

  return { ok: true };
}

async function deconnecterJoueur() {
  await sb.auth.signOut();
}

// Profil et adhésion du joueur connecté (lecture seule, protégée par RLS).
async function monProfil() {
  const { data: { user } } = await sb.auth.getUser();
  if (!user) return null;
  const { data, error } = await sb
    .from('profils')
    .select('id, nom, prenom, est_admin, valide')
    .eq('id', user.id)
    .single();
  if (error) return null;
  return data;
}

// ------------------------------------------------------------
// Journées, matchs et pronos (joueur connecté)
// ------------------------------------------------------------
let membreCache = null;

// Adhésion du joueur connecté à sa ligue (membres_ligue.id).
async function monMembre() {
  if (membreCache) return membreCache;
  const { data: { user } } = await sb.auth.getUser();
  if (!user) return null;
  const { data, error } = await sb
    .from('membres_ligue')
    .select('id, ligue_id')
    .eq('profil_id', user.id)
    .limit(1)
    .single();
  if (error) return null;
  membreCache = data;
  return data;
}

function heureParis(date) {
  const jour = new Intl.DateTimeFormat('fr-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
  const heure = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit', hour12: false }).format(date);
  return { date: jour, heure };
}

// Liste des journées avec drapeau "toutes terminées", au format attendu par l'écran.
async function statutJournees() {
  const { data: matchs, error } = await sb.from('matchs').select('journee, statut');
  if (error) return { success: false };
  const parJournee = {};
  matchs.forEach(m => {
    parJournee[m.journee] = parJournee[m.journee] ?? { journee: m.journee, toutesTerminees: true };
    if (m.statut !== 'termine') parJournee[m.journee].toutesTerminees = false;
  });
  return { success: true, statuts: Object.values(parJournee) };
}

// Matchs d'une journée, avec mes pronos et mes points, au format de construireLigneMatch.
async function pronosJournee(numero) {
  const membre = await monMembre();
  if (!membre) return { success: false };

  const [{ data: matchs }, { data: journee }, { data: pronos }, { data: points }] = await Promise.all([
    sb.from('matchs').select('*').eq('journee', numero).order('date_heure'),
    sb.from('journees').select('match_score_exact_id').eq('numero', numero).single(),
    sb.from('pronos').select('*').eq('membre_id', membre.id),
    sb.from('points_pronos').select('*').eq('membre_id', membre.id),
  ]);
  if (!matchs) return { success: false };

  const pronoParMatch = Object.fromEntries((pronos || []).map(p => [p.match_id, p]));
  const pointsParMatch = Object.fromEntries((points || []).map(p => [p.match_id, p.points]));
  const maintenant = Date.now();

  return {
    success: true,
    matchs: matchs.map(m => {
      const d = new Date(m.date_heure);
      const { date, heure } = heureParis(d);
      const p = pronoParMatch[m.id];
      return {
        idMatch: m.id,
        domicile: m.equipe_domicile,
        exterieur: m.equipe_exterieur,
        date,
        heure,
        statut: m.statut,
        verrouille: d.getTime() <= maintenant,
        prono: p ? p.choix : null,
        typePronostic: journee && journee.match_score_exact_id === m.id ? 'score_exact' : 'simple',
        scoreDomicilePredit: p ? p.score_domicile : null,
        scoreExterieurPredit: p ? p.score_exterieur : null,
        coteDomicile: m.cote_1,
        coteNul: m.cote_n,
        coteExterieur: m.cote_2,
        scoreDomicileReel: m.score_domicile,
        scoreExterieurReel: m.score_exterieur,
        points: pointsParMatch[m.id] ?? 0,
      };
    }),
  };
}

// Enregistre un prono. Le serveur refuse après le coup d'envoi (règle RLS).
async function sauvegarderProno(idMatch, choix, scoreDomicile, scoreExterieur) {
  const membre = await monMembre();
  if (!membre) return { success: false, reason: 'erreur_reseau' };
  const { error } = await sb.from('pronos').upsert({
    membre_id: membre.id,
    match_id: idMatch,
    choix,
    score_domicile: scoreDomicile === '' || scoreDomicile === null ? null : Number(scoreDomicile),
    score_exterieur: scoreExterieur === '' || scoreExterieur === null ? null : Number(scoreExterieur),
    modifie_le: new Date().toISOString(),
  }, { onConflict: 'membre_id,match_id' });
  if (error) {
    return error.code === '42501'
      ? { success: false, reason: 'verrouille' }
      : { success: false, reason: 'erreur' };
  }
  return { success: true };
}

// ------------------------------------------------------------
// Classements (général, HighRoller, 2ème partie)
// ------------------------------------------------------------
// Forme attendue par chargerClassement : { success, classement: [{rang, nom, prenom, points, gain, paye, payeHR, delta}] }
async function classementLigue(type) {
  const [{ data: membres, error: errM }, { data: gains, error: errG }] = await Promise.all([
    sb.from('classement_membres').select('*'),
    sb.from('gains_membres').select('membre_id, gain_general, gain_highroller, gain_retour'),
  ]);
  if (errM || errG) return { success: false };

  const gainPar = Object.fromEntries((gains || []).map(g => [g.membre_id, g]));

  const avecNom = (type === 'retour'
    ? membres.filter(m => m.total_retour !== null)
    : type === 'highroller' ? membres.filter(m => m.highroller) : membres)
    .map(m => ({
      rang: type === 'retour' ? m.rang_retour : type === 'highroller' ? m.rang_dans_groupe_hr : m.rang_general,
      nom: m.nom,
      prenom: m.prenom,
      points: type === 'retour' ? m.total_retour : m.total,
      gain: gainPar[m.membre_id]?.[type === 'retour' ? 'gain_retour' : type === 'highroller' ? 'gain_highroller' : 'gain_general'] || 0,
      paye: m.paye,
      payeHR: m.paye_hr,
      delta: null,
    }))
    .sort((a, b) => (a.rang ?? 9999) - (b.rang ?? 9999));

  return { success: true, classement: avecNom };
}

// ------------------------------------------------------------
// Prono de fin de saison (podium + relégation)
// ------------------------------------------------------------
// Clés du prono, comme dans l'ancien écran : equipe1..3 (podium) et equipe16..18 (relégation).
const CLES_FINAL = ['equipe1', 'equipe2', 'equipe3', 'equipe16', 'equipe17', 'equipe18'];

// Liste des équipes (depuis les matchs de la saison, sans cotes pour l'instant).
async function listeEquipes() {
  const { data, error } = await sb.from('matchs').select('equipe_domicile');
  if (error) return { success: false };
  const noms = [...new Set(data.map(m => m.equipe_domicile))].sort();
  return { success: true, equipes: noms.map(nom => ({ nom })) };
}

// Verrouillage : au coup d'envoi du premier match de la saison.
async function dateVerrouFinal() {
  const { data } = await sb.from('matchs').select('date_heure').order('date_heure').limit(1).single();
  return data ? new Date(data.date_heure) : null;
}

async function pronoFinal() {
  const membre = await monMembre();
  if (!membre) return { success: false };
  const verrou = await dateVerrouFinal();
  const { data } = await sb.from('pronos_fin_saison').select('positions').eq('membre_id', membre.id).maybeSingle();
  const positions = data ? data.positions : {};
  const prono = { verrouille: verrou ? Date.now() >= verrou.getTime() : false };
  CLES_FINAL.forEach(k => { prono[k] = positions[k] || ''; });
  return { success: true, prono };
}

async function enregistrerPronoFinal(equipes) {
  const membre = await monMembre();
  if (!membre) return { success: false, reason: 'erreur_reseau' };
  const positions = {};
  CLES_FINAL.forEach(k => { positions[k] = equipes[k] || ''; });
  const { error } = await sb.from('pronos_fin_saison').upsert(
    { membre_id: membre.id, positions },
    { onConflict: 'membre_id' }
  );
  if (error) return error.code === '42501' ? { success: false, reason: 'verrouille' } : { success: false, reason: 'erreur' };
  return { success: true };
}

// Pronos finaux des autres : visibles seulement après le verrouillage (règle RLS).
async function pronosFinalDesAutres() {
  const moi = await monMembre();
  const { data, error } = await sb
    .from('pronos_fin_saison')
    .select('positions, membre_id, membres_ligue!inner(profil_id, profils:profils!membres_ligue_profil_id_fkey!inner(nom, prenom))');
  if (error) return { success: false };
  const joueurs = (data || []).filter(p => !moi || p.membre_id !== moi.id).map(p => {
    const prof = p.membres_ligue.profils;
    const positions = p.positions || {};
    const aProno = CLES_FINAL.some(k => positions[k]);
    const j = { nom: prof.prenom + ' ' + prof.nom, aProno };
    CLES_FINAL.forEach(k => { j[k] = positions[k] || ''; });
    return j;
  }).sort((a, b) => a.nom.localeCompare(b.nom));
  return { success: true, joueurs };
}

// ------------------------------------------------------------
// Pronostic aléatoire pour une journée (seulement les matchs sans prono, pas encore commencés)
// ------------------------------------------------------------
async function pronoAleatoireJournee(numero) {
  const membre = await monMembre();
  if (!membre) return { success: false };
  const [{ data: matchs }, { data: pronos }] = await Promise.all([
    sb.from('matchs').select('id, date_heure').eq('journee', numero),
    sb.from('pronos').select('match_id').eq('membre_id', membre.id),
  ]);
  if (!matchs) return { success: false };
  const dejaPronostiques = new Set((pronos || []).map(p => p.match_id));
  const maintenant = Date.now();
  const lignes = matchs
    .filter(m => !dejaPronostiques.has(m.id) && new Date(m.date_heure).getTime() > maintenant)
    .map(m => {
      const choix = ['1', 'N', '2'][Math.floor(Math.random() * 3)];
      const ecart = () => 1 + Math.floor(Math.random() * 3);
      let sd = 0, se = 0;
      if (choix === '1') { sd = ecart(); se = Math.floor(Math.random() * sd); }
      else if (choix === '2') { se = ecart(); sd = Math.floor(Math.random() * se); }
      else { sd = se = Math.floor(Math.random() * 3); }
      return { membre_id: membre.id, match_id: m.id, choix, score_domicile: sd, score_exterieur: se, modifie_le: new Date().toISOString() };
    });
  if (!lignes.length) return { success: true, ajoutes: 0 };
  const { error } = await sb.from('pronos').upsert(lignes, { onConflict: 'membre_id,match_id', ignoreDuplicates: true });
  if (error) return { success: false, reason: error.code === '42501' ? 'verrouille' : 'erreur' };
  return { success: true, ajoutes: lignes.length };
}

// ------------------------------------------------------------
// Bandeaux : bonus de journée, statistiques de journée
// ------------------------------------------------------------
// Nom affiché d'un membre, à partir de sa ligne profils embarquée.
function nomMembre(membreAvecProfil) {
  const p = membreAvecProfil.profils;
  return p ? p.prenom + ' ' + p.nom : '';
}

// Points par membre pour une journée (points > 0 = bonne réponse sur ce match).
async function pointsDeLaJournee(numero) {
  const { data: matchs } = await sb.from('matchs').select('id').eq('journee', numero);
  if (!matchs || !matchs.length) return null;
  const ids = matchs.map(m => m.id);
  const { data: points } = await sb.from('points_pronos').select('membre_id, match_id, points').in('match_id', ids);
  return { ids, points: points || [] };
}

async function statsJournee(numero) {
  const donnees = await pointsDeLaJournee(numero);
  if (!donnees) return { success: false };
  const moi = await monMembre();
  const totalParMembre = {};
  donnees.points.forEach(p => { totalParMembre[p.membre_id] = (totalParMembre[p.membre_id] || 0) + Number(p.points || 0); });
  const valeurs = Object.values(totalParMembre);
  if (!valeurs.length || valeurs.every(v => v === 0)) return { success: true, aucunPoint: true };

  const max = Math.max(...valeurs);
  const meilleurs = Object.keys(totalParMembre).filter(id => totalParMembre[id] === max).map(Number);
  const { data: membres } = await sb.from('membres_ligue').select('id, profils!membres_ligue_profil_id_fkey(nom, prenom)').in('id', meilleurs);
  const nomsMax = (membres || []).map(nomMembre).sort();

  return {
    success: true,
    mesPoints: moi ? totalParMembre[moi.id] || 0 : 0,
    moyenne: valeurs.reduce((a, b) => a + b, 0) / valeurs.length,
    max,
    nomsMax,
  };
}

// Bonus de la journée : paliers (6/9 et plus) selon bonus_ligue de ma ligue.
async function bonusJournee(numero) {
  const moi = await monMembre();
  if (!moi) return { success: false };
  // Bonus progressif : affiché selon les matchs déjà joués, marqué provisoire tant que la journée n'est pas close.
  const { data: matchsJournee } = await sb.from('matchs').select('statut').eq('journee', numero);
  const provisoire = !matchsJournee || !matchsJournee.length || matchsJournee.some(m => m.statut !== 'termine');
  const donnees = await pointsDeLaJournee(numero);
  if (!donnees) return { success: false };

  const { data: paliersLigue } = await sb.from('bonus_ligue').select('seuil, points').eq('ligue_id', moi.ligue_id);
  const { data: membres } = await sb.from('membres_ligue').select('id, profils!membres_ligue_profil_id_fkey(nom, prenom)').eq('ligue_id', moi.ligue_id);
  if (!paliersLigue || !membres) return { success: false };

  // Nombre de bonnes réponses par membre sur la journée.
  const bonnes = {};
  donnees.points.forEach(p => { if (Number(p.points) > 0) bonnes[p.membre_id] = (bonnes[p.membre_id] || 0) + 1; });

  const bonusPour = nb => {
    const eligibles = paliersLigue.filter(p => nb >= p.seuil).sort((a, b) => b.seuil - a.seuil);
    return eligibles.length ? Number(eligibles[0].points) : 0;
  };

  const groupes = {};
  membres.forEach(m => {
    const nb = bonnes[m.id] || 0;
    const bonus = bonusPour(nb);
    if (bonus <= 0) return;
    groupes[nb] = groupes[nb] || { nbBonnes: nb, bonus, joueurs: [] };
    groupes[nb].joueurs.push({ nom: nomMembre(m), idJoueur: m.id });
  });

  const paliers = Object.values(groupes).sort((a, b) => b.nbBonnes - a.nbBonnes);
  return { success: true, paliers, provisoire };
}

// Journée de départ : la première journée qui n'est pas entièrement terminée.
async function journeeActuelle() {
  const rep = await statutJournees();
  if (!rep.success) return { success: false };
  const triees = rep.statuts.map(s => s.journee).sort((a, b) => a - b);
  const ouverte = rep.statuts.filter(s => !s.toutesTerminees).map(s => s.journee).sort((a, b) => a - b)[0];
  return { success: true, journee: ouverte ?? triees[triees.length - 1] ?? 1 };
}

// Pronos des autres sur un match, groupés par choix (1 / N / 2) puis "sans prono".
// Visible seulement après le coup d'envoi : la règle RLS filtre les autres pronos avant.
async function pronosDesAutres(idMatch) {
  const moi = await monMembre();
  if (!moi) return { success: false };
  const [{ data: membres }, { data: pronos }] = await Promise.all([
    sb.from('membres_ligue').select('id, profils!membres_ligue_profil_id_fkey(nom, prenom)').eq('ligue_id', moi.ligue_id),
    sb.from('pronos').select('membre_id, choix').eq('match_id', idMatch),
  ]);
  if (!membres) return { success: false };
  const choixParMembre = Object.fromEntries((pronos || []).map(p => [p.membre_id, p.choix]));
  const groupes = { '1': [], 'N': [], '2': [], sansProno: [] };
  membres.forEach(m => {
    const nom = nomMembre(m);
    const c = choixParMembre[m.id];
    if (c) groupes[c].push(nom); else groupes.sansProno.push(nom);
  });
  const liste = ['1', 'N', '2']
    .filter(c => groupes[c].length)
    .map(c => ({ choix: c, joueurs: groupes[c].sort(), total: groupes[c].length }))
    .concat(groupes.sansProno.length ? [{ choix: 'sans prono', joueurs: groupes.sansProno.sort(), total: groupes.sansProno.length, sansProno: true }] : []);
  return { success: true, groupes: liste };
}

// Matchs en attente = matchs reportés (statut 'reporte'), affichés dans le bandeau.
async function matchsEnAttente() {
  const { data, error } = await sb
    .from('matchs')
    .select('journee, equipe_domicile, equipe_exterieur, date_heure')
    .eq('statut', 'reporte')
    .order('date_heure');
  if (error) return { success: false };
  return {
    success: true,
    matchs: data.map(m => {
      const { date, heure } = heureParis(new Date(m.date_heure));
      return { journee: m.journee, domicile: m.equipe_domicile, exterieur: m.equipe_exterieur, date, heure };
    }),
  };
}

// ------------------------------------------------------------
// Paris entre joueurs (side bets) : points = total du classement général
// ------------------------------------------------------------
async function sideBets() {
  const moi = await monMembre();
  if (!moi) return { success: false };
  const [{ data: paris }, { data: classement }] = await Promise.all([
    sb.from('side_bets').select('mise, commentaire, joueur1, joueur2, membres1:membres_ligue!side_bets_joueur1_fkey(profils:profil_id(nom, prenom)), membres2:membres_ligue!side_bets_joueur2_fkey(profils:profil_id(nom, prenom))').eq('ligue_id', moi.ligue_id),
    sb.from('classement_membres').select('membre_id, total').eq('ligue_id', moi.ligue_id),
  ]);
  if (!paris) return { success: false };
  const totalPar = Object.fromEntries((classement || []).map(c => [c.membre_id, Number(c.total)]));
  const joueur = (id, m) => {
    const p = m && m.profils ? m.profils : { nom: '', prenom: '' };
    return { nom: p.nom, prenom: p.prenom, points: totalPar[id] || 0 };
  };
  return {
    success: true,
    sideBets: paris.map(s => ({
      mise: s.mise,
      commentaire: s.commentaire,
      joueur1: joueur(s.joueur1, s.membres1),
      joueur2: joueur(s.joueur2, s.membres2),
    })),
  };
}

// Pronos d'un joueur sur une journée (vue admin / détail du bonus).
// Les matchs non terminés n'affichent pas le prono : visible seulement après le coup d'envoi (RLS).
async function pronosJoueurJournee(idMembre, numero) {
  const [{ data: matchs }, { data: pronos }, { data: points }] = await Promise.all([
    sb.from('matchs').select('id, equipe_domicile, equipe_exterieur, statut, date_heure').eq('journee', numero).order('date_heure'),
    sb.from('pronos').select('match_id, choix').eq('membre_id', idMembre),
    sb.from('points_pronos').select('match_id, points').eq('membre_id', idMembre),
  ]);
  if (!matchs) return { success: false };
  const pronoPar = Object.fromEntries((pronos || []).map(p => [p.match_id, p.choix]));
  const pointsPar = Object.fromEntries((points || []).map(p => [p.match_id, Number(p.points)]));
  return {
    success: true,
    matchs: matchs.map(m => ({
      domicile: m.equipe_domicile,
      exterieur: m.equipe_exterieur,
      termine: m.statut === 'termine',
      prono: pronoPar[m.id] || null,
      points: pointsPar[m.id] || 0,
    })),
  };
}

// Liste des membres de la ligue pour les menus admin (identifiant = membre, pas profil).
async function listeMembresAdmin() {
  const { data, error } = await sb
    .from('classement_membres')
    .select('membre_id, nom, prenom')
    .order('nom', { ascending: true })
    .order('prenom', { ascending: true });
  if (error || !data) return [];
  return data.map(m => ({ idJoueur: m.membre_id, nomAffiche: m.prenom + ' ' + m.nom }));
}

// Ajouter ou retirer un joueur : passe par la fonction Edge admin-joueurs.
// La fonction vérifie elle-même que l'appelant est administrateur.
const URL_FONCTION_ADMIN = SUPABASE_URL + '/functions/v1/admin-joueurs';

async function appelerAdminJoueurs(corps) {
  const { data: { session } } = await sb.auth.getSession();
  if (!session) return { success: false, reason: 'non_connecte' };
  try {
    const r = await fetch(URL_FONCTION_ADMIN, {
      method: 'POST',
      headers: {
        apikey: SUPABASE_KEY,
        Authorization: 'Bearer ' + session.access_token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(corps),
    });
    return await r.json();
  } catch (e) {
    return { success: false, reason: 'reseau' };
  }
}

// Horaires des matchs d'une journée (écran admin).
async function horairesJournee(numero) {
  const [{ data: matchs, error }, { data: journee }] = await Promise.all([
    sb.from('matchs').select('*').eq('journee', numero).order('date_heure'),
    sb.from('journees').select('match_score_exact_id').eq('numero', numero).single(),
  ]);
  if (error || !matchs) return { success: false, matchs: [] };
  return {
    success: true,
    matchs: matchs.map(m => {
      const { date, heure } = heureParis(new Date(m.date_heure));
      return {
        idMatch: m.id,
        domicile: m.equipe_domicile,
        exterieur: m.equipe_exterieur,
        date,
        heure,
        typePronostic: journee && journee.match_score_exact_id === m.id ? 'score_exact' : 'simple',
      };
    }),
  };
}

// Convertit une date et une heure saisies (heure de Paris) en instant réel.
function parisVersInstant(date, heure) {
  const [a, mo, j] = date.split('-').map(Number);
  const [h, mi] = heure.split(':').map(Number);
  const supposé = Date.UTC(a, mo - 1, j, h, mi);
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', hour12: false })
      .formatToParts(new Date(supposé)).map(x => [x.type, x.value])
  );
  const versParis = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour) % 24, Number(p.minute));
  return new Date(supposé - (versParis - supposé));
}

// Enregistre les nouveaux horaires d'une journée. Seuls les matchs modifiés sont mis à jour.
async function sauvegarderHorairesAdmin(journee, horaires) {
  const { data: actuels, error } = await sb.from('matchs').select('id, date_heure').eq('journee', journee);
  if (error || !actuels) return { success: false };
  const parId = Object.fromEntries(actuels.map(m => [String(m.id), m]));
  let corriges = 0;
  for (const h of horaires) {
    const existant = parId[String(h.idMatch)];
    if (!existant || !h.date || !h.heure) continue;
    const nouveau = parisVersInstant(h.date, h.heure).toISOString();
    if (new Date(existant.date_heure).getTime() === new Date(nouveau).getTime()) continue;
    const { error: errMaj } = await sb.from('matchs').update({ date_heure: nouveau }).eq('id', existant.id);
    if (errMaj) return { success: false, corriges };
    corriges++;
  }
  const { data: journeeRow } = await sb.from('journees').select('match_score_exact_id').eq('numero', journee).single();
  const { data: exact } = journeeRow && journeeRow.match_score_exact_id
    ? await sb.from('matchs').select('equipe_domicile, equipe_exterieur').eq('id', journeeRow.match_score_exact_id).single()
    : { data: null };
  return { success: true, corriges, scoreExact: exact ? exact.equipe_domicile + ' - ' + exact.equipe_exterieur : 'aucun' };
}

// Historique des tentatives d'un joueur (écran admin).
// Les champs viennent de la colonne details (jsonb) ; on lit les noms de l'ancien format
// et on garde des valeurs de repli si un champ manque.
async function historiqueJoueur(idMembre) {
  const { data: membre, error: errMembre } = await sb
    .from('membres_ligue').select('profil_id').eq('id', idMembre).single();
  if (errMembre || !membre) return { success: false, lignes: [] };
  const { data, error } = await sb
    .from('historique')
    .select('action, details, cree_le')
    .eq('profil_id', membre.profil_id)
    .order('cree_le', { ascending: false })
    .limit(200);
  if (error || !data) return { success: false, lignes: [] };
  return {
    success: true,
    lignes: data.map(h => {
      const d = h.details || {};
      return {
        horodatage: h.cree_le,
        journee: d.journee ?? '',
        idMatch: d.idMatch ?? d.match_id ?? '',
        valeurTentee: d.valeurTentee ?? d.valeur ?? h.action,
        valeurPrecedente: d.valeurPrecedente ?? d.valeur_precedente ?? '',
        statut: d.statut ?? h.action,
      };
    }),
  };
}

// Classement final : la fonction sync-classement lit le classement SofaScore et enregistre
// les 18 positions uniquement quand la saison est terminée. Les points se calculent dans la base.
const URL_FONCTION_CLASSEMENT = SUPABASE_URL + '/functions/v1/sync-classement';

async function calculerClassementFinalAdmin() {
  const { data: { session } } = await sb.auth.getSession();
  if (!session) return { success: false, reason: 'non_connecte' };
  try {
    const r = await fetch(URL_FONCTION_CLASSEMENT, {
      method: 'POST',
      headers: { apikey: SUPABASE_KEY, Authorization: 'Bearer ' + session.access_token, 'Content-Type': 'application/json' },
      body: '{}',
    });
    return await r.json();
  } catch (e) {
    return { success: false, reason: 'reseau' };
  }
}

// Cotes 1 / N / 2 d'une journée : fonction Edge recuperer-cotes (admin).
const URL_FONCTION_COTES = SUPABASE_URL + '/functions/v1/recuperer-cotes';

async function recupererCotesAdmin(journee) {
  const { data: { session } } = await sb.auth.getSession();
  if (!session) return { success: false, reason: 'non_connecte' };
  try {
    const r = await fetch(URL_FONCTION_COTES, {
      method: 'POST',
      headers: { apikey: SUPABASE_KEY, Authorization: 'Bearer ' + session.access_token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ journee: journee }),
    });
    return await r.json();
  } catch (e) {
    return { success: false, reason: 'reseau' };
  }
}
