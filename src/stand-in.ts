// A text that stands in for the page asked for — a human check, a sign-in form,
// an error page, a tool's own refusal — told apart from a page ABOUT one.
//
// No phrase can do that: "verify you are human" is what the check says, and
// what a forum question, a FAQ and a glossary quote. What differs is the rest.
// A check says nothing else; a page goes on to talk about its subject. So a text
// is read sentence by sentence, each is asked whether it SAYS the thing (opens
// as the check itself speaks) or merely comes with it (a ray ID, "please wait"),
// and the verdict is on what is left over. Pure: no I/O, no import.

interface Voice {
  /** Sentences only the thing itself says, from their first word. */
  says: RegExp;
  /** Sentences that come with it and prove nothing alone. */
  goesWith?: RegExp;
}

/** A page of its own is longer than this, whatever it quotes. */
const MAX_CHARS = 4000;

/** Each pattern of a list, at the start of a sentence. */
const opens = (...patterns: string[]): RegExp => new RegExp(`^(?:${patterns.join("|")})`, "i");

// Markdown around a line, and nothing that quotes it: `> ` and a quotation mark
// are somebody reporting what a check said.
const LEAD = /^[\s#*_|]+/;
const LINK = /!?\[([^[\]]*)\]\([^()\s]*\)/g;
const ONLY_LINKS = /^(?:[-+•·|,/\s]|\d+\.\s|!?\[[^[\]]*\]\([^()\s]*\))+$/;

// "shop.test Please enable JS…": the page's own name on the line above, joined to it.
const HOST_FIRST = /^[\w-]+(?:\.[\w-]+)+ (?=\p{Lu})/u;

interface Sentence {
  text: string;
  /** Nothing but links: a menu, a way home. */
  links: boolean;
}

function sentences(text: string): Sentence[] {
  const out: Sentence[] = [];
  for (const line of text.split("\n")) {
    const links = line.includes("](") && ONLY_LINKS.test(line.replace(LEAD, ""));
    const flat = line
      .replace(LINK, "$1")
      .replace(/[*_`]{1,3}/g, "")
      .replace(/[’ʼ]/g, "'")
      .replace(/\s+/g, " ");
    for (const s of flat.split(/(?<=[.!?…])\s+|(?<=[。！？])/)) {
      const t = s.replace(LEAD, "").replace(HOST_FIRST, "").trim();
      if (/[\p{L}\p{N}]/u.test(t)) out.push({ text: t, links });
    }
  }
  return out;
}

// "Access denied: how the ministry closed its archives" is an article's title.
const TITLED = /[:—–-] ?(?:how|what|why|when|who|comment|pourquoi|quand|wie|warum|como|por que)\b/i;
const BARE_HOST = /^(?:https?:\/\/)?[\w-]+(?:\.[\w-]+)+\/?$/;
const bare = (s: string): string => s.normalize("NFD").replace(/\p{M}/gu, "");
const tries = (re: RegExp | undefined, s: string): boolean => !!re && (re.test(s) || re.test(bare(s)));

/** Whether a text says the thing, and little that is not of it: at most `share` times as much. */
function speaks(text: string, voice: Voice, share = 1): boolean {
  const t = text.trim();
  if (!t || t.length > MAX_CHARS) return false;
  let said = 0;
  let other = 0;
  for (const s of sentences(t)) {
    if (!TITLED.test(s.text) && tries(voice.says, s.text)) said += s.text.length;
    else if (!s.links && !BARE_HOST.test(s.text) && !tries(voice.goesWith, s.text)) other += s.text.length;
  }
  return said > 0 && other <= said * share;
}

// ── A human check ───────────────────────────────────────────────────────────

const HUMAN = "(?:an? )?(?:human|person|robot|bot|real)";
const CHECK: Voice = {
  says: opens(
    `(?:please |to continue,? |let's )*(?:verify|confirm|prove)(?: that)? (?:you are|you're|you aren't|your)(?: not)? ?(?:${HUMAN}|identity|browser)`,
    `(?:in order to .{1,30}, )?(?:we|[\\w.-]+\\.\\w+|this (?:site|website)) (?:just |first |now )*(?:needs?|has|have|wants?|must)(?: to)? (?:verify|confirm|check|be sure|make sure|ensure|review)\\b.*(?:\\b${HUMAN}\\b|your (?:browser|connection))`,
    "verifying (?:that )?(?:you|your|the|if)\\b",
    "checking (?:your|if|that|whether|the)\\b",
    `(?:making|ensuring|we're making) (?:sure )?(?:that )?you(?:'re| a?re)? not a (?:ro)?bot`,
    `are you (?:really )?${HUMAN}\\W*$`,
    "i(?:'m| am) (?:not a robot|a? ?human)",
    "(?:human|security|browser|bot|robot|captcha|anti-bot) (?:check|verification|challenge)(?: (?:in progress|required|needed))?\\W*$",
    "(?:additional )?(?:security )?(?:check|verification) (?:is )?required",
    "(?:please )?(?:complete|solve|solving|pass|finish) (?:the|this|a|an)\\b.*(?:action|challenge|captcha|check|verification|puzzle)",
    "press (?:&|and) hold(?: the button)?(?: to (?:confirm|verify|prove|continue).*)?\\W*$",
    "(?:please )?(?:enter|type|retype) the (?:characters|letters|text|words|code) (?:you see|shown|displayed|below|in the image|above)",
    "please enable js and disable any ad ?blocker",
    "(?:our|the) (?:systems?|network) (?:has|have) detected unusual",
    "(?:we've|we have|we) (?:detected|noticed) (?:some )?(?:unusual|suspicious|automated)",
    "(?:unusual|suspicious|automated) (?:traffic|activity|requests?) (?:from|detected)",
    "(?:you are|you're) seeing this (?:page )?because the administrator of this website has set up",
    "attention required! \\| cloudflare",
    "this (?:page|website|site|step|check|challenge) (?:checks to see|verifies|is checking|uses a security service|is displayed while)\\b",
    "a required part of this site couldn't load",
    "pardon our interruption",
    // The titles its script writes for Cloudflare's own page, with their ellipsis.
    "(?:just a moment|one moment,? please|un instant|nur einen moment|un momento|um momento)\\s?(?:\\.{3}|…)$",
    // French, German, Spanish, Italian, Portuguese.
    "(?:veuillez )?(?:verifie[zr]|confirme[zr]|prouve[zr]) que vous (?:etes|n'etes)",
    "(?:je ne suis pas un robot|etes-vous un (?:humain|robot)|verification (?:de securite|que vous|humaine))",
    "(?:[\\w.-]+\\.\\w+ doit|nous devons|nous voulons) (?:verifier|nous assurer)|verification (?:de votre navigateur|en cours)",
    "entrez les caracteres affiches",
    "(?:bitte )?(?:bestatigen|beweisen) sie,? (?:bitte )?,?dass sie",
    "(?:uberprufung|wir uberprufen|ihr browser wird)\\b.*(?:mensch|browser|sicherheit)",
    "(?:por favor,? )?(?:verifi(?:que|car|ca)|confirme|demuestre) que (?:usted |voce )?(?:no )?(?:es|eres|e|nao e)\\b",
    "verifica(?:re)? (?:di essere|che sei)",
    // Japanese, Chinese, Korean.
    ".{0,12}人間であることを",
    "请(?:验证|确认|完成).{0,6}(?:真人|验证)",
    "請(?:驗證|確認|完成).{0,6}(?:人類|真人|驗證)",
    ".{0,8}(?:사람인지|로봇이 아닙니다)",
  ),
  goesWith: opens(
    "(?:just a |one )?moment\\b",
    "(?:please )?(?:wait|stand by|be patient)\\b",
    "loading|calculating|redirecting|success\\W*$",
    "attention required",
    "(?:please )?(?:enable|turn on|allow|disable)\\b.*(?:javascript|js|cookies|jshelter|blocker|plugin|extension)",
    "javascript|cookies (?:are|must)",
    "(?:sadly, )?(?:you|your browser)\\b.*(?:javascript|cookies|redirect|requested content)",
    "(?:in order to|to) (?:continue|proceed|regain access|access|protect|prevent|discuss|do this)",
    "(?:cloudflare )?(?:ray|incident|request|event|block|support|reference|session|error|ref)(?: (?:id|code|number|no\\.)\\b|\\s*[:#])",
    "(?:your |client )?ip(?: address)?\\s*[:#]",
    "(?:performance|security|protected|powered|secured)(?: (?:&|and) security)? by\\b",
    "ddos protection|bot (?:protection|management)|access (?:is )?(?:temporarily )?restricted",
    "(?:the|this|your) (?:process|check|verification|request|requests|access|block|page|traffic|website|browser|computer)\\b.*(?:automatic|automated|seconds|robot|\\bbots?\\b|malicious|expire|redirect|restricted|anubis version|blocked)",
    "why (?:did|do|am|is|have|was) (?:i|this|you)\\b|what (?:can|should) i do",
    "if (?:you|this|the)\\b.*(?:connection|network|administrator|human|persist|problem|continue|again|robot|bot|javascript|page)",
    "access to this (?:page|site) has been denied|this requires javascript|begin\\W*$",
    "as you were browsing|there are a few reasons|you've disabled|you're a power user|a third-party browser plug-?in",
    "in the meantime|completing the captcha|sometimes you may",
    "(?:please )?(?:try again|refresh|reload|contact|go back|email|click|tap|tick|check the box|slide|drag)\\b",
    "learn more|privacy|terms|cookies?(?: policy| settings)?\\W*$|(?:©|copyright)|need help|help\\W*$|contact us\\W*$|log in|sign in|create account",
    // Anubis explaining itself.
    "this can and does cause downtime|anubis (?:is a compromise|uses a proof-of-work scheme)|the idea is that at individual scales",
    "ultimately, this is a (?:placeholder|hack)|please note that anubis|mascot design|protected by anubis|this website is running anubis",
  ),
};

/**
 * Whether the text is a check speaking to its visitor, and not a page that
 * mentions one. `beside` is for a page with the check's widget on it, which may
 * word its request in ways not known here.
 */
export const isCheckSpeaking = (text: string, beside: "nothing" | "a widget" = "nothing"): boolean => speaks(text, CHECK, beside === "nothing" ? 1 : 2);

// ── What a host's tool brings instead of the page ───────────────────────────

const PLACE = "(?:page|url|link|address|site|website|article|document|file|content|resource|request)";
const ACCOUNT =
  "(?:e-?mail|user ?name|user id|login|identifiant|adresse e-?mail|benutzername|usuario|correo(?: electronico)?|phone)(?:(?: address)?(?: or (?:e-?mail|user ?name|phone)(?: address| number)?)?)?";
const SECRET = "(?:password|pass ?code|mot de passe|passwort|kennwort|contrasena|senha|parola d'ordine)";
const COME_IN = "(?:sign|log) ?(?:in|on)|se connecter|connexion|connectez-vous|identifiez-vous|anmelden|einloggen|iniciar sesion|inicia sesion|accedi|entrar";

const SIGN_IN: Voice = {
  says: opens(
    `(?:please )?(?:${COME_IN})(?: (?:here|now|below|first|required|page))?\\W*$`,
    `(?:please )?(?:${COME_IN}),? (?:to|with|using|or|a|pour|avec|um|mit|para|con)\\b`,
    `(?:you (?:must|need to|have to)|please|members? (?:must|only)) (?:be )?(?:sign|log)(?:ged)? ?in\\b`,
    `${ACCOUNT}\\s*[*:]*$`,
    `(?:enter |your |votre |ihr |su |tu )*${SECRET}\\s*[*:]*$`,
    "(?:forgot(?:ten)?|lost|reset)\\b.*(?:password|username)|mot de passe oublie|passwort vergessen|(?:olvidaste|has olvidado|olvido)\\b",
  ),
  goesWith: opens(
    "(?:remember me|keep me (?:signed|logged) in|stay signed in|show(?: password)?|rester connecte|angemeldet bleiben)",
    "(?:new (?:here|to)|don't have an account|no account|not a member|need an account|already have|create (?:an? )?(?:new )?account|register|sign up|join)\\b",
    "(?:continue|sign in|log in) with\\b|or\\W*$|ou\\W*$|oder\\W*$",
    "(?:by (?:signing|logging|continuing|clicking))\\b|this site is protected by|(?:privacy|terms|help|contact|cookies?|home|welcome(?: back)?)\\b.{0,30}$|(?:©|copyright)",
    "creer un compte|s'inscrire|konto erstellen|registrieren|crear (?:una )?cuenta|registrate",
  ),
};
const ASKS_SECRET = new RegExp(`(?:^|\\n)[\\s#*_]*(?:(?:enter|your|votre|ihr|su|tu) )*${SECRET}\\s*[*:]*\\s*(?:\\n|$)`, "i");
const COME_IN_TO_READ = opens(
  `(?:you (?:must|need to|have to)|please|members? (?:must|only)) (?:be )?(?:sign|log)(?:ged)? ?in\\b`,
  `(?:please )?(?:${COME_IN}),? (?:to|pour|um|para)\\b.*(?:continu|read|view|access|see|proceed|lire|acced|lesen|leer|ver)`,
);

const DEAD: Voice = {
  says: opens(
    "(?:oops|whoops|sorry|error|http|status)?[\\s!,.:-]*(?:error )?(?:code )?(?:404|410)(?: error)?(?:[\\s:.,!—–-]+(?:error|not found|gone|page not found|file not found|oops)[\\s\\S]{0,20})?\\W*$",
    `(?:oops|whoops|sorry)?[\\s!,.:-]*(?:${PLACE} )?(?:not found|gone)(?: \\(?(?:404|410)\\)?)?\\W*$`,
    `(?:oops|whoops|sorry|unfortunately)?[\\s!,.:-]*(?:but )?(?:the|this|that) (?:requested )?${PLACE}\\b.{0,80}?(?:(?:could not|couldn't|can't|cannot|can not|was not|wasn't) (?:be )?found|(?:does not|doesn't|no longer) exists?|(?:is|has been|was|may have been) (?:no longer available|removed|deleted|moved))(?: (?:on|at|or|from) .{0,60})?\\W*$`,
    `(?:oops|whoops|sorry|unfortunately)?[\\s!,.:-]*(?:but )?we (?:can't|cannot|couldn't|could not|can not) find (?:the|that|this|a) ${PLACE}`,
    "page (?:introuvable|non trouvee)|(?:la|cette) page\\b.{0,60}(?:n'existe pas|n'existe plus|introuvable)|erreur 404",
    "seite (?:wurde )?nicht gefunden|die (?:angeforderte )?seite\\b.{0,60}(?:nicht gefunden|existiert nicht)|fehler 404",
    "pagina no encontrada|la pagina\\b.{0,60}no (?:existe|se encuentra)|pagina non trovata|pagina nao encontrada",
  ),
  goesWith: opens(
    "(?:oops|whoops|sorry|uh-oh)\\W*$",
    "(?:it|the (?:page|link|url|address))\\b.*(?:moved|removed|deleted|renamed|mistyped|incorrect|broken|expired)",
    "(?:please )?(?:check|try|go|return|back|visit|use|search|head|take me|start)\\b",
    "(?:if you|perhaps|maybe|you (?:may|can|might))\\b.*(?:page|url|address|link|search|home|typed|mistyped)",
    "additionally, a 404|nginx|apache|microsoft-iis|cloudflare|(?:©|copyright)|home(?:page)?\\W*$|contact(?: us)?\\W*$|error\\W*$",
  ),
};

const REASON =
  "(?:unauthorized|forbidden|access denied|blocked|payment required|too many requests|(?:internal )?server error|bad gateway|(?:service )?(?:temporarily )?unavailable|gateway time-?out|bad request|method not allowed|unavailable for legal reasons)";
const REFUSED: Voice = {
  says: opens(
    `(?:error |http |status |code )*(?:4\\d\\d|5\\d\\d)?[\\s:—–-]*${REASON}\\W*$`,
    "(?:error |http |status |code )+[45]\\d\\d\\W*$",
    "(?:access|permission) (?:to this (?:page|site|resource) )?(?:is |has been |was )?denied",
    "(?:you don't|you do not) have (?:permission|access|authorization)\\b",
    "(?:sorry, )?you (?:have been|are|were) (?:blocked|unable to access|denied|banned)",
    "(?:your|this|the) (?:access|request|ip(?: address)?|connection) (?:to .{1,60} )?(?:was|has been|is|could not be) (?:blocked|denied|refused|rejected|forbidden|satisfied)",
    "(?:the|this) (?:site|server|website|service|page) (?:is (?:temporarily |currently )?(?:unavailable|down|overloaded)|(?:encountered|returned) an? .{0,20}error)",
    "acces (?:refuse|interdit)|zugriff verweigert|acceso denegado",
  ),
  goesWith: opens(
    "(?:cloudflare )?(?:ray|incident|request|event|block|support|reference|error|ref)(?: (?:id|code|number|no\\.)\\b|\\s*[:#])",
    "(?:your |client )?ip(?: address)?\\s*[:#]|https?:\\/\\/errors\\.edgesuite\\.net",
    "why (?:have|was|am) i\\b|what can i do|this website is using a security service|the action you just performed|there are several actions",
    "you can (?:email|contact)|please (?:include|try|contact|check|wait|come back)|try again|(?:performance|security)\\b.* by\\b",
    "nginx|apache|varnish|cloudflare|openresty|(?:©|copyright)|generated by cloudfront|(?:if|we can't connect)\\b.*(?:server|again|later|administrator|owner)",
  ),
};

const REACH = "(?:fetch|access|retrieve|open|read|load|browse|get|view|visit|reach|connect to|scrape|download|crawl)(?:ing)?";
const TARGET = `(?:.{0,40}\\b${PLACE}s?\\b|it\\b|https?:\\/\\/)`;
const TOOL: Voice = {
  says: opens(
    `(?:(?:i'm |i am |we're |we are )?(?:very |so )?sorry,?(?: but)? |unfortunately,? |i apologi[sz]e,?(?: but)? |it (?:seems|looks like|appears)(?: that)? )*(?:i|we)(?:'m| am|'re| are| was| were)? (?:currently )?(?:unable|not able|can't|cannot|couldn't|could not|can not|failed|wasn't able|weren't able|do not have|don't have)(?: to| the ability to| access to)?(?: directly| successfully)? (?:${REACH}|web|internet)?\\s?${TARGET}`,
    `(?:error|failed|unable|failure|could not|couldn't|cannot|can't)[\\s:]+(?:to |while |when |during )?(?:${REACH})\\b`,
    "(?:the )?(?:fetch|request|navigation|page load|tool call|webfetch|connection)(?: to .{1,80})? (?:failed|was blocked|was refused|was denied|timed out|errored|returned (?:an? )?(?:error|http|status|[45]\\d\\d)|has been blocked)",
    "(?:the )?(?:site|page|server|website|url|link)\\b.{0,60}(?:returned|responded with|gave|answered with) (?:an? )?(?:http |error |status |code )*(?:error|[45]\\d\\d)",
    "(?:request|error|fetch|http)\\b.{0,20}(?:failed with )?status(?: code)?:? [45]\\d\\d",
    "(?:typeerror: )?fetch failed|(?:net::)?err_[a-z_]+|(?:error: )?(?:get|read|connect)[a-z]* e(?:notfound|connrefused|connreset|timedout|ai_again)",
    "(?:operation|request|navigation)? ?tim(?:ed|e) ?-?out\\b",
  ),
  goesWith: opens(
    "(?:this|it|that) (?:may|might|could|is likely|is probably|appears|seems|is|usually|typically)\\b",
    "(?:would|could|can|do) you\\b|(?:you|if you)\\b.*(?:paste|copy|share|try|visit|open|provide|browser|directly|url)|let me know|please\\b|(?:i can|i could|i'd) (?:help|try|still)|alternatively",
    "(?:the )?(?:site|page|server|website|url|link|request|error|reason|status)\\b.*(?:block|bot|robots|login|sign|denied|refus|restrict|unavailable|403|404|401|429|50\\d|captcha|paywall)",
  ),
};
/** A tool that opens on its failure may go on at length about what it would have found. */
const TOOL_MAX_CHARS = 800;

const SHELL: Voice = {
  says: opens(
    "(?:please |you need to |you must )?(?:enable|turn on|activate) (?:javascript|js|cookies)\\b",
    "(?:sorry, )?(?:this|our|the) (?:app|application|site|website|page)\\b.{0,60}(?:requires|needs|without|doesn't work|does not work|won't work)\\b.{0,20}(?:javascript|cookies)",
    "(?:it (?:looks|seems) like |we've detected that )?(?:javascript|cookies) (?:is|are|must be|has been) (?:disabled|required|not enabled|enabled|turned off)",
    "(?:we're sorry but )?\\S+ doesn't work properly without javascript",
    "your browser (?:does not|doesn't) (?:support|accept|have) (?:javascript|cookies)",
  ),
  goesWith: opens("(?:please )?(?:enable|reload|refresh|wait|try|continue|click)\\b|loading|to continue|(?:©|copyright)|if (?:you|this)\\b"),
};

/** How much more than the thing itself a page titled as one may hold: its menus. */
const TITLE_SHARE = 8;

/** What stood in for the page, in a text that brought none of it. */
export interface StandIn {
  /** As in ReadObstacle; unset for a failure that says "later", or only that the tool brought nothing. */
  kind?: "sign-in" | "paywall" | "dead" | "refused";
  /** The status the text names; 0 when it names none. */
  status: number;
  /** In a sentence: "supplied …". */
  what: string;
}

const statusIn = (text: string): number => Number(/(?<![\d.])(4\d\d|5\d\d)(?![\d.,]*\d)/.exec(text.slice(0, 600))?.[1] ?? 0);

/**
 * What a text is when it is not the page it was brought for: the form that asks
 * who you are, an error page, the refusal of a site or of the tool itself, a
 * request for JavaScript. Undefined for a page, one about a 404 or a login
 * included. `signs` is what is known besides the text: that its markup holds a
 * password field, or that it was read at a sign-in address.
 * A title that says it too (`title`) leaves room for a site's menus around it.
 */
export function standIn(text: string, signs: { password?: boolean; door?: boolean; title?: string } = {}): StandIn | undefined {
  const title = (signs.title ?? "").split(/\s+[|·–—-]\s+/).map((t) => t.trim());
  const told = (voice: Voice): boolean => speaks(text, voice, title.some((t) => t && !TITLED.test(t) && tries(voice.says, t)) ? TITLE_SHARE : 1);
  const first = sentences(text.slice(0, MAX_CHARS));
  if (told(SIGN_IN) && (signs.password || signs.door || ASKS_SECRET.test(text) || first.some((s) => tries(COME_IN_TO_READ, s.text))))
    return { kind: "sign-in", status: 0, what: "a sign-in page" };
  if (told(DEAD)) return { kind: "dead", status: statusIn(text), what: "an error page: there is no such page" };
  const refused = told(REFUSED);
  // A heading is a title, and "I can't open this page" is one of a help article's.
  const toolSpeaks =
    speaks(text, TOOL) ||
    (text.trim().length <= TOOL_MAX_CHARS &&
      first[0] !== undefined &&
      !/^\s*#/.test(text) &&
      /[.:!)]$/.test(first[0].text) &&
      !TITLED.test(first[0].text) &&
      tries(TOOL.says, first[0].text));
  if (refused || toolSpeaks) {
    const status = statusIn(text);
    if (status === 404 || status === 410) return { kind: "dead", status, what: "an error: there is no such page" };
    if (status === 401) return { kind: "sign-in", status, what: "an error: it asks for an account" };
    if (status === 402) return { kind: "paywall", status, what: "an error: it is paid for" };
    const later =
      status === 408 || status === 429 || status >= 500 || /\btim(?:ed|e) ?-?out\b|unavailable|overloaded|econn|enotfound|eai_again/i.test(text.slice(0, 600));
    return { ...(later ? {} : { kind: "refused" as const }), status, what: refused ? "an error page" : "its own failure to read it" };
  }
  if (speaks(text, SHELL)) return { status: 0, what: "a page that asks for JavaScript or cookies" };
  return undefined;
}
