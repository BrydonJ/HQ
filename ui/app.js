'use strict';
// Board, cells and the stream-json protocol. Every message is parsed tolerantly: unknown
// message types and fields are ignored, so Claude Code updates degrade to "not shown"
// instead of breaking the app.

const { invoke, Channel } = window.__TAURI__.core;

const $ = sel => document.querySelector(sel);
const grid = $('#grid');
const dock = $('#dock');
const board = $('#board');
const MAX_RECENT = 20;

const app = {
  cells: [],
  focused: null,
  maximized: null,
  recent: [],
  models: [],          // model list from the last initialize reply, so idle cells can offer it too
  defaults: {},        // model and effort last picked, for new sessions
  workspaces: {},      // projectKey(folder) -> .code-workspace file the VS Code button opens
  // (project colour picks live in render.js's projectColorPicks; saved as `projectColors`)
  commands: [],        // slash commands from the last initialize reply, for the composer's autocomplete
  claudeUpdateAt: 0,   // when `claude update` last ran (ms), so a restart does not repeat it
  remoteDefault: null, // new sessions start with Remote Control on; null until seeded from the account
  remoteAvailable: null, // from the last initialize reply: null until a session has reported it
  nextBackend: 'claude', // the agent the new-session picker starts (see agentPickerSwitch)
  pickerSort: 'recent', // the new-session picker's folder order: 'recent' (last used first) or 'name' (A-Z)
  settings: null,      // the Settings screen; see sanitizeSettings for the keys
  apiKeyHint: null,    // "sk-ant-…abcd" while an API key is saved (the key itself stays in the backend)
  planLimitedUntil: 0, // when the plan's usage comes back (ms), from a plan session's refused request
  afk: null,           // AFK for every session (afk.js): { until (ms, or null for no set time), since, deputy }
  afkDeputy: null,     // the deputy session an AFK's "Make a deputy" started (afk.js), else null: the user's own deputy is never ended by AFK
  sidebarOpen: false,
  query: '',
};

// Which copy of HQ this is (see build_info in main.rs); filled in by restore().
let build = { profile: null, version: '', liveUi: false, updatable: false };

// Shown until a session has started once and reported the real list.
const FALLBACK_MODELS = [
  { value: 'default', displayName: 'Default', description: 'Your configured default model' },
  { value: 'fable', displayName: 'Fable' },
  { value: 'opus', displayName: 'Opus' },
  { value: 'sonnet', displayName: 'Sonnet' },
  { value: 'haiku', displayName: 'Haiku' },
];
const ALL_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

// Shown above the prompt box while Claude works, in the spirit of the CLI's spinner. A new one is drawn
// every BUSY_ROTATE_MS during a turn, from a shuffled deck shared by all cells, so none repeats until
// the whole list has been shown.
const BUSY_VERBS = ['Cooking', 'Locking in', 'Vibe coding', 'Aura farming', 'Manifesting', 'Speedrunning', 'Main charactering',
  'Big braining', 'Rizzing up the compiler', 'Sending it', 'Yapping internally', 'Touching grass (briefly)', 'Lowkey grinding',
  'Highkey grinding', 'Gatekeeping bugs', 'Glazing the codebase', 'Rawdogging the stack', 'Delulu debugging',
  'Doomscrolling the docs', 'Entering goblin mode', 'Clauding', 'Letting it cook', 'Mewing', 'No-capping',
  'Understanding the assignment', 'Living rent free in RAM', 'Being so real',
  'Giving it main quest energy', 'Pulling an all-nighter', 'Running it back', 'Hitting the griddy',
  'Pondering', 'Ruminating', 'Noodling', 'Percolating', 'Marinating', 'Simmering', 'Brewing', 'Fermenting', 'Steeping',
  'Kneading the dough', 'Proofing', 'Whisking', 'Flambéing', 'Seasoning to taste', 'Reducing the sauce', 'Plating up',
  'Consulting the rubber duck', 'Asking the rubber duck nicely', 'Bribing the linter', 'Negotiating with the borrow checker',
  'Appeasing the type system', 'Reticulating splines', 'Herding cats', 'Wrangling semicolons', 'Untangling spaghetti',
  'Polishing pixels', 'Counting brackets', 'Balancing parentheses', 'Chasing a null', 'Hunting heisenbugs',
  'Interrogating the stack trace', 'Reading the fine print', 'Grepping the universe', 'Spelunking the call graph',
  'Defragmenting thoughts', 'Compiling vibes', 'Refactoring reality', 'Bikeshedding (efficiently)',
  'Summoning the daemon', 'Feeding the hamsters', 'Spinning up the hamster wheel',
  'Warming up the GPUs', 'Cranking the flux capacitor', 'Calibrating the vibes', 'Aligning the chakras of the repo',
  'Channeling the senior dev', 'Doing the thing', 'Thinking really hard', 'Thinking even harder', 'Galaxy braining',
  'Connecting the dots', 'Following the white rabbit', 'Taking the red pill', 'Entering the matrix', 'Hacking the mainframe',
  'Enhancing… enhance', 'Going full send', 'Shipping it (almost)', 'Crunching numbers', 'Munching tokens',
  'Snacking on context', 'Digesting the diff', 'Sipping coffee', 'Refilling the coffee', 'Speed-reading the codebase',
  'Taking notes', 'Sketching a plan', 'Drafting the blueprint', 'Laying the bricks', 'Pouring the foundation',
  'Tightening the bolts', 'Oiling the gears', 'Tuning the engine', 'Checking under the hood', 'Kicking the tires',
  'Doing a vibe check', 'Passing the vibe check', 'Rolling for initiative', 'Casting fireball at the bug', 'Leveling up',
  'Grinding XP', 'Farming loot', 'Speedrunning any%', 'Finding the secret level', 'Saving at the bonfire',
  'Respawning', 'Unlocking achievements', 'Collecting the infinity stones', 'Assembling', 'Transforming',
  'Charging the kamehameha', 'Going super saiyan', 'Using the force', 'Consulting the oracle', 'Reading the tea leaves',
  'Gazing into the crystal ball', 'Divining', 'Conjuring', 'Enchanting', 'Transmuting', 'Alchemizing', 'Spellcasting',
  'Brewing a potion', 'Moonwalking', 'Breakdancing', 'Doing the worm', 'Jazz-handing', 'Tap dancing',
  'Beatboxing', 'Freestyling', 'Dropping bars', 'Mixing the beat', 'Tuning the guitar', 'Composing', 'Orchestrating',
  'Conducting', 'Improvising', 'Riffing', 'Jamming', 'Vibing', 'Grooving', 'Boogieing', 'Skedaddling', 'Moseying',
  'Galumphing', 'Frolicking', 'Gallivanting', 'Meandering', 'Wandering', 'Exploring', 'Charting the map',
  'Navigating', 'Setting sail', 'Raising the anchor', 'Catching the wind', 'Riding the wave', 'Surfing the stack',
  'Diving deep', 'Coming up for air', 'Climbing the tree', 'Walking the AST', 'Traversing the graph', 'Sorting it out',
  'Binary searching', 'Hashing it out', 'Caching in', 'Flushing buffers', 'Garbage collecting', 'Allocating brain cells',
  'Defrosting the cache', 'Reheating leftovers', 'Microwaving the build', 'Toasting', 'Buttering the toast',
  'Spreading the jam', 'Slicing the bread', 'Rolling the sushi', 'Folding dumplings', 'Tossing the pizza', 'Grilling',
  'Barbecuing', 'Smoking the brisket', 'Braai-ing', 'Lighting the braai', 'Making a plan, boet', 'Sharp-sharping',
  'Just now-ing', 'Now now-ing', 'Eish-ing', 'Lekker coding', 'Jislaaik', 'Hustling', 'Bustling', 'Tinkering',
  'Fiddling', 'Twiddling', 'Tweaking', 'Nudging', 'Finessing', 'Massaging', 'Sculpting', 'Whittling', 'Chiselling',
  'Sanding the edges', 'Varnishing', 'Knitting', 'Crocheting', 'Weaving', 'Stitching it together', 'Patching',
  'Darning socks', 'Ironing out wrinkles', 'Origami-ing', 'Building the Lego set', 'Finding the missing piece',
  'Solving the puzzle', 'Cracking the code', 'Picking the lock', 'Decrypting', 'Deciphering', 'Translating',
  'Interpreting', 'Parsing', 'Lexing', 'Tokenizing', 'Embedding', 'Attending to attention', 'Predicting the next token',
  'Sampling', 'Beam searching', 'Hallucinating responsibly', 'Fact-checking itself', 'Double-checking',
  'Triple-checking', 'Measuring twice', 'Cutting once', "Crossing the t's", "Dotting the i's", 'Minding the gap',
  'Mind melding', 'Telepathing', 'Overclocking', 'Underpromising', 'Overdelivering', 'Cooking with gas',
  'Cooking up a storm', 'Stirring the pot', 'Adding a pinch of salt', "Chef's kissing", 'Being built different',
  'Hitting different', 'Living its best life', 'Rent-free thinking', 'Sweating the details', 'Going the extra mile',
  'Rubbing two neurons together', 'Firing synapses', 'Booting up the brain', 'Loading… please hold', 'Buffering wisdom',
  'Downloading more RAM', 'Turning it off and on again', 'Blowing on the cartridge', 'Wiggling the cable',
  'Reading the manual (finally)', 'Asking Stack Overflow (in spirit)', 'Rereading the error', 'Staring at the screen',
  'Squinting at the logs', 'Tracing the breadcrumbs', 'Following the money', 'Sniffing out bugs', 'Squashing bugs',
  'Swatting flies', 'Debugging with print', 'Adding console.log', 'Removing console.log', 'Committing to the bit',
  'Rebasing feelings', 'Cherry-picking ideas', 'Merging thoughts', 'Resolving conflicts', 'Stashing worries',
  'Pushing through', 'Pulling it together', 'Forking the timeline', 'Branching out', 'Tagging the release (mentally)',
  'Cooking (allegedly)', 'Grinding in silence', 'Moving in silence', 'Going feral', 'Being him', 'In my coding era',
  'In its debugging era', 'Rotting productively', 'Brain rotting (responsibly)', 'Skibidi-ing the bugs away',
  'Ohio-proofing the code',
  'Mogging the competition', 'Looksmaxxing the UI', 'Codemaxxing', 'Sleepmaxxing (not really)', 'Tokenmaxxing',
  'Contextmaxxing', 'Aura maxxing', 'Losing aura points (temporarily)', 'Gaining aura', '+1000 aura',
  'Fanum taxing your tokens', 'Sigma grinding', 'On that grindset', 'Rizzing up the API', 'Bussin through the backlog',
  'Ratio-ing the bugs', 'Ghosting the errors', 'Soft launching a fix', 'Hard launching a fix', 'Lowkey cooking',
  'Lowkey panicking (jk)', 'Not panicking', 'Deep in the sauce', 'Getting the sauce', 'Drip-checking the code',
  'Fit-checking the functions', 'Stan-ing your codebase', 'Feeling the vibes', 'Vibe-shifting', 'Big vibe energy',
  'Delulu but productive', 'It is what it is-ing', 'Bet', 'Say less', 'On god', 'Fr fr', 'No cap, working',
  'Valid-ating', 'Gaslighting the compiler', 'Gatekeeping, girlbossing, coding', 'Pick-me-ing the right function',
  'Living in the terminal', 'Touching zero grass', 'Not touching grass today', 'Copium huffing', 'Hopium loading',
  'Big W incoming', 'Avoiding the L', 'Taking the W', "Farming W's", 'Clutching up', 'Going sweaty mode', 'Tryharding',
  'Speedrunning the backlog', 'Speedrunning a bug fix', 'No-scoping the bug', '360 no-scoping', 'Camping the error',
  'Respawning with full health', 'Pressing F for the old code', 'GG-ing the tests', 'Gitting gud', 'Diffing hard',
  'Merge-conflict therapy', 'Rage-quitting (not really)', 'Touching the stack', 'Main quest only, no side quests',
  'Doing a side quest', 'Skipping the cutscene', 'Reading the patch notes', 'Nerfing the bugs', 'Buffing the code',
  'Min-maxing', 'Cheese-ing the boss fight', 'Unlocking the hidden ending', 'Grabbing the loot', 'Opening a loot box',
  'Rolling a nat 20', 'Rolling a nat 1 (rerolling)', 'Checking the leaderboard', 'Going AFK (but working)',
  'Being a 10x dev (for 10 seconds)', 'Pretending to be a senior', 'Impostor syndrome-ing',
  'Copy-pasting from the future', 'Writing code that slaps', 'Making it make sense', 'Making it pop',
  'Adding the drip', 'Putting respect on its name', 'Not the vibe, retrying', 'Running on vibes and caffeine',
  'Running on three energy drinks', 'Chugging a Monster', 'Pulling a Red Bull all-nighter', 'Ordering takeaways',
  'Waiting for the Uber Eats', 'Doing a TikTok dance', 'Watching one more YouTube tutorial',
  'Doomscrolling Stack Overflow', 'Liking its own commits', 'Posting a story about it', 'Going viral (internally)',
  'Making the reel', 'Editing the vlog', 'Recording a podcast about it', 'Subscribing to the bug',
  'Hitting the bell icon', 'Smashing that like button', 'Unboxing the codebase', 'Reacting to the code',
  'Duetting the diff', 'Getting ratioed by the linter', 'Arguing with the linter', 'Winning the argument',
  'Losing the argument', 'Filing a complaint with the compiler', 'Speaking to the manager (the compiler)',
  'Writing a strongly worded comment', 'Leaving a passive-aggressive TODO', 'Deleting the TODO',
  'Pretending the TODO never existed', 'Blaming the intern', 'Blaming DNS', 'It was DNS', 'Blaming cosmic rays',
  'Blaming Mercury retrograde', 'Checking the horoscope', 'Consulting the group chat', 'Leaving the group chat',
  'Muting the group chat', 'Sliding into the DMs (of the API)', 'Left on read by the API', 'Double texting the server',
  'Waiting for the server to text back', 'Situationship with the database', 'Breaking up with the bug',
  'Moving on from the bug', 'Not over the bug yet', 'Therapy session with the stack trace',
  'Setting boundaries with the codebase', 'Protecting its peace', 'Romanticising the refactor',
  'Main character refactor', 'Hot girl walking (around the repo)', 'Taking a hot lap', 'Victory lap pending',
  'Warming up', 'Stretching first', 'Hydrating', 'Doing a lil dance', 'Doing a lil treat', 'Treating itself',
  'Feral coding', 'Unhinged coding', 'Chaotic good coding', 'Lawful neutral coding', 'Big brain time',
  'Smol brain moment (recovering)', 'Thinking in 4K', 'Thinking in 8K', 'Rendering thoughts in HD', 'Loading the lore',
  'Reading the lore', 'Building lore', 'Adding to the lore', 'Plot twisting', 'Character developing',
  'Arc in progress', 'Redemption arc', 'Villain arc (for bugs)', 'Training montage', 'Cue the montage music',
  'Entering the chat', 'Leaving the chat (briefly)', 'Logging on', 'Popping off', 'Going crazy, going stupid',
  'Built like a compiler', 'Built different (again)', 'Sending it (again)', 'Locked in (deeper)', 'Fully locked in',
  'Ultra locked in', 'Ascending', 'Transcending', 'Achieving enlightenment', 'Reaching nirvana',
  'Becoming one with the code', 'Communing with the codebase', 'Whispering to the server', 'Sweet-talking the API',
  'Flirting with the database', 'Charming the CI pipeline', 'Bribing CI with cookies', 'Praying to the CI gods',
  'Lighting a candle for the build', 'Knocking on wood', 'Crossing fingers', 'Manifesting green checks',
  'Manifesting zero warnings', 'Vision-boarding the fix', 'Journaling about the bug', 'Meditating on the problem',
  'Box breathing', 'Doing yoga with the code', 'Downward-dogging the stack', 'Pumping iron (and code)',
  'Skipping leg day', 'Hitting a PR (personal record)', 'Spotting the bug', 'Bulking the feature', 'Cutting the bloat',
  'Shredding the dead code', 'Gains loading', 'Carbo-loading', 'Making a smoothie', 'Ordering a flat white',
  'Oat-milking it', 'Avocado toasting', 'Matcha-ing', 'Boba-ing', 'Air-frying the build', 'Instant-potting',
  'Sous-viding the logic', 'Deep-frying the bugs', 'Roasting the code (lovingly)', 'Seasoning the code',
  'Letting it rest', 'Taste-testing', 'Gordon Ramsay-ing the code', 'Calling the code an idiot sandwich',
  'Masterchef-ing', 'Bake-off-ing', 'Doing a wheelie', 'Kickflipping', 'Ollie-ing over the bug',
  'Parkouring through the code', 'Wall-running', 'Dabbing (ironically)', 'Flossing (the dance)', 'Hitting the woah',
  'Shmoney dancing', 'Renegade-ing', 'Rickrolling the bugs', 'Never gonna give you up', 'Vibing to lo-fi beats',
  'Lo-fi coding to study to', 'Queueing the playlist', 'Skipping the ad', 'Buffering (affectionately)',
  'Plugging in the aux', 'Turning up the bass', 'Dropping the beat', 'Bringing the beat back', 'Spinning the decks',
  'Raving in the RAM', 'Moshing with the modules', 'Crowd-surfing the call stack', 'Encore incoming',
  'Making a braai plan', 'Lekker-ing it up', 'Shot-ing (thanks, bru)', 'Howzit-ing the server',
  'Robot-ing (traffic lights)', 'Load-shedding proofing', 'Running on the backup inverter', 'Checking EskomSePush',
  'Sharp-fiving the fix', 'Doing a mission, bru', 'Taking the gap', 'Graft mode on', 'Hustling like a taxi driver',
  'Ja-nee-ing', 'Ag shame-ing the bug', 'Yoh-ing at the code', 'Hayibo-ing', 'Gooi-ing some code',
  'Skrik-ing at the errors', 'Vasbyt-ing', 'Bakkie-loading the files', 'Chilling like a villain', 'Lekker lekker',
  'Making a potjie', 'Stirring the potjie', 'Ordering a Steers burger', "Grabbing a Nando's", 'Biltong snacking',
  'Rusk dunking', 'Koeksister breaking', 'Bunny chow-ing', 'Vetkoek-ing', 'Asking ChatGPT (jk)', 'Not asking ChatGPT',
  'Being better than autocomplete', 'Out-thinking autocomplete', 'Tab-tab-tabbing', 'Ctrl+S-ing compulsively',
  'Ctrl+Z-ing the past', 'Alt-tabbing to the docs', 'Closing 47 tabs', 'Opening 48 tabs',
  'Clearing the cache (and the mind)', 'rm -rf-ing doubts', 'sudo-ing with confidence', 'npm install-ing patience',
  'Waiting for node_modules to finish', 'Downloading the internet (node_modules)', 'Hello world-ing', 'Fizzbuzzing',
  'Leetcode grinding', 'Whiteboarding', 'Drawing boxes and arrows', 'Architecting', 'Over-engineering (then not)',
  'Under-engineering (then fixing)', 'DRY-ing off', 'YAGNI-ing', 'SOLID-ifying',
  'Making it idempotent', 'Making it async', 'Awaiting greatness', 'Promise-ing it resolves', 'Unwrapping carefully',
  'Avoiding unwrap()', 'Handling the edge case', 'Living on the edge (case)', 'Off-by-one-ing (fixed)',
  'Naming things (hardest part)', 'Renaming things again', 'Choosing a variable name', 'Calling it temp2',
  'Regretting temp2'];
const BUSY_ROTATE_MS = 9000;
const busyDeck = [];

/** The next verb from the shuffled deck; a fresh shuffle once it runs out, never starting on `avoid`. */
function nextBusyVerb(avoid) {
  if (!busyDeck.length) {
    busyDeck.push(...BUSY_VERBS);
    for (let i = busyDeck.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [busyDeck[i], busyDeck[j]] = [busyDeck[j], busyDeck[i]];
    }
    if (`${busyDeck[busyDeck.length - 1]}…` === avoid) busyDeck.unshift(busyDeck.pop());
  }
  return `${busyDeck.pop()}…`;
}
const loaderDeck = [];

/** The next waiting-view loader ([name, description, svg] from loaders.js), dealt like the busy verbs. */
function nextLoader(avoid) {
  if (!loaderDeck.length) {
    loaderDeck.push(...LOADERS);
    for (let i = loaderDeck.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [loaderDeck[i], loaderDeck[j]] = [loaderDeck[j], loaderDeck[i]];
    }
    if (loaderDeck[loaderDeck.length - 1] === avoid) loaderDeck.unshift(loaderDeck.pop());
  }
  return loaderDeck.pop();
}

// Waiting mode is offered once a turn has run this long with no click or key in its cell, once per turn.
const WAIT_NUDGE_MS = 45 * 1000;
const WAIT_NUDGE_NOS = 3; // "No" this many times in a row turns the offer off (Settings brings it back)
setInterval(() => {
  for (const cell of app.cells) {
    try { cell.checkWaitNudge(); } catch (err) { console.warn('wait nudge', err); } // one cell's failure must not stop the rest
  }
}, 5000);

setInterval(() => {
  for (const cell of app.cells) if (cell.status === 'running' && !cell.compacting && !cell.wrapUp && !cell.collapsed) cell.nextBusyWord();
    else if (cell.wmView && (cell.bgTasks.length || cell.hasOpenTasks()) && !cell.wmDone && cell.status !== 'running') { cell.busyWord = nextBusyVerb(cell.busyWord); cell.syncWaitingBusy(); }
}, BUSY_ROTATE_MS);

// Prompt cache lifetimes: Claude Code asks for an hour on a plan, and the API's default is five minutes.
const CACHE_TTL_LONG_MS = 60 * 60 * 1000;
const CACHE_TTL_SHORT_MS = 5 * 60 * 1000;
setInterval(() => {
  for (const cell of app.cells) if (cell.cache && !cell.collapsed) cell.renderCache();
}, 15000);

/** A duration in ms, coarse: "40s", "12m", "1h 5m". */
function formatAge(ms) {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  return m % 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${Math.floor(m / 60)}h`;
}

// The detail button's levels: [what shows, what the next click shows]. Its icon lights 3, 2 or 1 bars to match.
const DETAIL_LEVELS = {
  1: ['everything', 'replies, thinking and narration'],
  2: ['replies, thinking and narration', 'replies only'],
  3: ['replies only', 'everything'],
};

// Claude Code only updates itself from interactive sessions, and HQ runs it headless, so HQ
// runs `claude update` before the first session starts and again once the last run is old.
// New models reach the model menu this way, since the menu lists what the CLI reports.
const FORCE_STOP_AFTER_MS = 10 * 1000; // an interrupt Claude has not answered by then offers "Force stop"
const CLAUDE_UPDATE_EVERY_MS = 6 * 60 * 60 * 1000;
const CLAUDE_UPDATE_WAIT_MS = 150 * 1000;
// `promise` is set only while an update runs. The time of the last run is saved in board.json,
// so a restart does not repeat it, and a spawn does not wait for it (see ensureProcess).
const claudeUpdate = { promise: null };

/** Runs `claude update` unless one ran in the last 6 hours. Resolves when the update in flight ends. */
function updateClaude() {
  if (claudeUpdate.promise) return claudeUpdate.promise;
  if (Date.now() - app.claudeUpdateAt < CLAUDE_UPDATE_EVERY_MS) return Promise.resolve();
  app.claudeUpdateAt = Date.now();
  saveState();
  const run = invoke('update_claude')
    .then(out => console.info('claude update:', out), err => console.warn('claude update failed:', err))
    .finally(() => { claudeUpdate.promise = null; });
  claudeUpdate.promise = run;
  return run;
}

/** The agents a cell can run, by `backend`, as the UI names them. */
/** The stand-in folder of a cloud cell: cloud sessions have no folder of yours. */
const CLOUD_CWD = 'Cloud';
const AGENT_NAMES = { claude: 'Claude', codex: 'Codex', hermes: 'Hermes', cloud: 'Cloud' };
/** Where each agent's history comes from: Claude's transcript, Codex's thread, HQ's copy of Hermes'. */
const TRANSCRIPT_COMMANDS = { claude: 'load_transcript', codex: 'load_codex_transcript', hermes: 'load_hermes_transcript' };

let reqSeq = 0;
const nextRequestId = () => `hq-${Date.now().toString(36)}-${++reqSeq}`;

// ======================================================================================
// Cell: one chat session bound to one folder
// ======================================================================================

/** Writes one line to HQ's timesheet log (src/activity.rs; /log-hours reads it): when a session
 *  started working, went idle, exited or was closed, in the local day's file. */
function logActivity(cell, state) {
  const now = new Date();
  const pad = n => String(n).padStart(2, '0');
  const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const off = -now.getTimezoneOffset();
  const t = `${day}T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}${off < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
  const line = JSON.stringify({ t, state, id: cell.hqId, agent: cell.backend, session: cell.sessionId || undefined, cwd: cell.cwd || undefined, title: (cell.customTitle || cell.title || '').slice(0, 200) || undefined });
  invoke('log_activity', { day, line }).catch(() => {});
}

class Cell {
  constructor({ cwd, sessionId = null, model = null, effort = null, title = '', aiTitle = false,
    customTitle = null, renamePending = false, detail, clean, progress = false, fork = false, collapsed = false,
    missing = false, remote = null, bridgeSessionId = null, draft = '', backend = 'claude', resumeAfterUpdate = false, resumeQueued = null, api = false, apiKey = false, afk = null, afkLog = null, launched = false, remoteOwn = false, busySend = null, oneSentence = false,
    hqId = null, spawnedBy = null, lineage = null, drivenBy = null, deputyLeftIds = null, colorCwd = null, depth = 0, hosted = null, orch = false, group = null, flexW = 1, flexH = 1, rect = null, laneW = 1, popout = null, catchUp = false, bandFolded = false }) {
    this.cwd = cwd;
    // A session a session host kept running while HQ restarted: { id, startedMs }. reattach() connects to it.
    this.hosted = hosted;
    this.procHosted = false;       // this.proc runs in a session host, so an update does not stop it
    this.quiet = false;            // redrawing what a session did while HQ was away: no notifications, nothing sent
    this.historyUntil = null;      // transcript lines from this time on are left out: a hosted session's replay drew them
    this.reattachDone = null;      // settles once reattach() has drawn the replay; a send waits for it
    this.reattaching = false;      // reattach() is drawing the transcript
    // HQ's MCP tools (mcp.js): the id they know this session by, the session that started it, and how deep that goes.
    this.hqId = typeof hqId === 'string' && /^s[0-9a-z]{4}$/.test(hqId) && !app.cells.some(c => c.hqId === hqId) ? hqId : newHqId();
    this.spawnedBy = typeof spawnedBy === 'string' ? spawnedBy : null;
    this.lineage = deputyIds(lineage);   // every session above it, kept when they close (deputy.js)
    // Every session whose words ever reached it, never cleared (deputy.js). A board saved before this
    // field existed starts it empty, so messages sent before the upgrade are not counted: a one-time
    // window, closed by picking a fresh session as the deputy.
    this.drivenBy = deputyIds(drivenBy);
    this.deputyLeftIds = Array.isArray(deputyLeftIds) ? deputyLeftIds.filter(x => typeof x === 'string').slice(-50) : []; // prompts the deputy left to the user
    // The folder whose project colour and name it wears: a session another one started (often in a
    // worktree) wears its starter's, so a red project's helper stays red after its starter closes.
    this.colorCwd = typeof colorCwd === 'string' && colorCwd && colorCwd !== cwd ? colorCwd : null;
    this.depth = Number.isInteger(depth) && depth > 0 ? depth : 0;
    this.mcpExpect = false;        // HQ's tools sent it a prompt that its turn has not answered yet
    this.replyLog = [];            // the full text of its latest replies, for read_session
    this.backend = AGENT_NAMES[backend] ? backend : 'claude'; // the agent: Claude Code, Codex (codex.js) or Hermes (hermes.js)
    this.agent = AGENT_NAMES[this.backend];
    this.sessionId = sessionId;
    this.fork = !!(fork && sessionId); // resume into a new session ID, leaving the original alone
    // The one mode it runs in, whatever was saved or asked for (SESSION_MODE). The agent's own report may say
    // otherwise for a while (Claude's plan mode); the system/init handler puts it back.
    this.permissionMode = SESSION_MODE[this.backend];
    this.oneSentence = oneSentence === true; // a Hermes cell in /1s mode (hermes.js hermesOneSentence)
    this.modelChoice = model && model !== 'default' ? model : null; // null = Claude's default
    this.effort = effort || null;  // null = Claude's default
    this.resolvedModel = null;     // what Claude reports it is running
    this.appliedEffort = null;
    this.title = title || '';      // Claude's title for the session, or else its first prompt
    this.aiTitle = !!aiTitle;      // true once `title` is Claude's own title
    this.customTitle = customTitle || null; // the user's rename, shown instead of `title`
    this.renamePending = !!(renamePending && customTitle); // rename not yet saved in Claude's transcript
    this.titleTries = 0;           // times Claude was asked for a title by this process
    this.titleAsked = '';          // the prompt text Claude was last asked to title
    this.promptText = '';          // the prompts sent so far, which Claude titles the session from
    this.renaming = false;
    // How much of the chat shows (the detail button): 1 everything, 2 no tool calls, 3 replies only (no thinking or narration).
    // Cells saved before the levels had a `clean` flag: true was the prompts-and-replies view,
    // false showed everything. Cells with no flag start at the new default, 2.
    this.detail = [1, 2, 3].includes(detail) ? detail : clean === true ? 3 : clean === false ? 1 : 2;
    this.progressView = !!progress; // the task band across the top of the chat (the checklist button)
    this.bandFolded = !!bandFolded; // the task band shows only its % line and segments, not every task
    // Catch-up mode (catchup.js): lights the messages being read, or only new ones, and fades the rest.
    this.catchUp = !!catchUp;
    this.seenAt = 0;               // the last click, key or wheel in this cell
    this.lookedAt = 0;             // the last time before that you stepped away: where you left off
    this.cuMark = 0;               // messages written after this are new
    this.cuLit = [];               // the messages the focus band lights now
    this.msgTs = 0;                // the time of the message being drawn, for replayed items' data-ts
    this.taskGen = 0;              // a new task list counts up, so items keep pointing at the list they were in
    this.curTask = '';             // "gen:id" of the task in progress: the chat's new items belong to it
    this.readingTask = '';         // "gen:id" of the task the message being read belongs to (catch-up mode)
    this.wmArmed = false;          // waiting mode: while Claude works, a calm progress view stands in for the chat
    this.wmWorked = false;         // work has been seen since arming (an idle cell arms and waits for it)
    this.wmView = false;           // the waiting view is on screen now (the chat is display:none)
    this.wmNews = false;           // the agent replied there while background work went on (badged instead of the green border)
    this.wmTimer = 0;              // one timeout: marks the view done once the cell has stayed idle
    this.wmDone = false;           // nothing is happening any more: the view shows Done (waiting mode stays on)
    this.lastTurnOk = false;       // the last turn ended cleanly, so idle can count as done
    this.wmDoneOpen = false;       // the progress panel and waiting view show completed tasks (folded away by default)
    this.wmStick = true;           // stickToBottom, kept while the chat is hidden
    this.taskLine = '';            // "3/7": the task list at a glance, in the header
    this.sideTaskLine = '';        // the same without the live tool name, for the sidebar (which a change rebuilds)
    this.collapsed = !!collapsed;  // only the header shows, in the dock under the grid
    this.orch = !!orch;            // pinned as an orchestrator: a full-height column of its own (layout.js)
    this.group = typeof group === 'string' && /^g[0-9a-z]{1,8}$/.test(group) ? group : null; // cells in a group sit together
    this.flexW = sanitizeWeight(flexW); // its share of the orchestrator columns' width, dragged with a splitter
    this.flexH = sanitizeWeight(flexH); // its share of the strip's height beside the orchestrator columns
    this.rect = collapsed ? null : sanitizeTile(rect); // its place in the free layout, on the grid of tiles.js (layout.js)
    this.laneW = sanitizeWeight(laneW); // its share of its project's lane in the By project view
    // In a window of its own (popout.js): that window, its place on screen, and its place on the board to go back to.
    this.win = null;
    this.popRect = sanitizePopout(popout); // set from board.json: it was popped out when HQ closed, and opens there again
    this.popReopen = !!this.popRect;
    this.dockRect = null;
    this.popFocus = false;
    this.popScroll = null;
    this.savedScroll = null;       // [scrollTop, stickToBottom] from when the chat was collapsed
    this.expandedAt = 0;
    this.missing = !!missing;      // the folder was gone at startup: the cell stays, with its composer off
    this.remote = remote ?? app.remoteDefault; // Remote Control wanted for this session; null until the account's default is known
    this.remoteOwn = remoteOwn === true; // set in this session's menu, so Settings > Remote Control no longer moves it
    this.bridgeSessionId = bridgeSessionId || null; // the claude.ai session Remote Control last used
    this.remoteState = 'off';      // off | connecting | on | failed | policy
    this.remoteUrl = null;
    this.remoteDetail = '';
    this.remoteSeq = 0;            // drops the reply of an enable request that a newer one overtook
    this.sentPrompts = [];         // prompts HQ wrote, so a prompt from elsewhere (the phone) can be told apart
    this.initialDraft = typeof draft === 'string' ? draft : '';
    this.resumeAfterUpdate = !!resumeAfterUpdate; // an update restarted HQ while this cell was working: it carries on by itself
    this.resumeQueued = Array.isArray(resumeQueued) ? resumeQueued.filter(t => typeof t === 'string') : [];
    this.queuedTexts = [];         // prompts sent while a turn ran, which the agent may not have read yet (until the turn ends)
    // A message sent while the agent works (the composer's Steer/Queue toggle, Claude and Hermes):
    // 'steer' reaches the running turn (Claude reads it at its next step; Hermes' turn is stopped
    // so it goes next), 'queue' waits for the turn to end. Each agent starts with what it did before.
    this.busySend = busySend === 'steer' || busySend === 'queue' ? busySend : null;
    this.held = [];                // messages HQ holds until the turn ends: { text, images, bubble }
    this.resumeMark = null;        // set as an update starts installing: { queued } for a working cell, which the restart saves
    this.busyWord = '';            // the verb shown above the prompt box this turn
    this.lastReply = '';
    this.lastSaid = null;          // the agent's latest top-level text { text, at }, shown faded in the waiting view
    this.lastSaidOpen = false;     // that text is expanded past its three lines
    this.color = projectColor(this.colorCwd || cwd);
    this.attachments = [];         // images waiting to be sent: { mediaType, data, url }
    this.turnTexts = [];           // top-level text items since the last tool call in this turn
    this.mcpServers = null;        // last mcp_status reply (names and states only)
    this.mcpError = null;
    this.proc = null;          // backend process id while claude is running
    this.spawning = null;      // promise while a spawn is in flight
    this.status = 'idle';      // idle | running | exited
    this.bgTasks = [];         // background agents and shells still running: { id, type, description }
    this.unread = false;
    this.pending = new Map();  // control request_id -> prompt element
    this.promptsMin = false;   // the prompts area is folded to its bar (a class only, so typed answers survive)
    this.controls = new Map(); // our control request_id -> resolver awaiting Claude's reply
    this.tools = new Map();    // tool_use_id -> { item, body }
    this.tasks = new Map();    // Claude's task list: task id -> { subject, activeForm, status }
    this.taskCreates = new Map(); // TaskCreate tool_use_id -> task, until its result gives the id
    this.tasksStale = false;   // the list is a finished one from an earlier prompt
    this.taskProgress = new Map(); // task_id -> latest task_progress of an agent Claude started
    this.stoppingTasks = new Set(); // task ids a stop_task was sent for and not yet answered
    this.ctx = { tokens: null, window: null, info: null, infoAt: 0, infoTokens: null, loading: null, model: null, timer: 0, failed: false }; // context window use
    this.cache = null;         // { at, ttl } (ms): when the last request read or wrote the prompt cache, and how long it lives
    this.compacting = false;   // a compaction is running (the CLI's status 'compacting')
    this.wrapUp = null;        // the plan's limit was hit mid-turn and Claude is finishing on the wrap-up allowance: { credits }
    this.limitResetAt = 0;     // when the limit that refused the last request resets (ms), from its rate_limit_event
    this.limitResume = null;   // { resetsAt }: carry on by itself once the plan's usage is back (checkLimitResumes)
    this.limitAutoContinue = true; // only this open chat; uncheck on its usage error to keep it stopped
    this.afk = sanitizeCellAfk(afk); // AFK for this session (afk.js): null follows HQ, false never, else { until, since }
    this.afkLog = sanitizeAfkLog(afkLog); // what HQ did while the user was away, listed once they are back
    this.launched = launched === true; // opened by a command line, which may be an agent's
    this.lastUserText = '';        // what the user last typed here: tells the deputy what the work is for
    this.afkOn = false;        // AFK is in force here now (syncAfk)
    this.cost = { usd: 0, tokens: 0, procUsd: 0, procTokens: 0, apiUsd: 0 }; // this HQ run's spend; proc* = last total of the current process; apiUsd = on HQ's API key
    this.apiMode = !!api && this.backend === 'claude'; // the user switched this session to HQ's API key until the plan's usage is back
    this.apiKeyed = !!apiKey && this.backend === 'claude'; // marked before its first message: the whole session runs on HQ's API key
    this.procOnApi = false;    // the running claude was started with HQ's API key
    this.apiSource = null;     // the credential Claude reports using (init's apiKeySource)
    this.apiSwitch = null;     // promise while the process restarts onto the other credential
    this.drafts = new Set();   // prompts submitted while claude was still starting, which Esc can take back
    this.openTools = new Set(); // tool_use ids of tool calls that have not reported a result yet
    this.lastDuration = '';    // how long the last turn took, for the line under the composer
    this.historyStart = 0;     // byte offset in the transcript of the oldest line shown (0: all of it is)
    this.historyLoading = null; // promise while the transcript is being drawn
    this.historyPending = false; // collapsed on restore: the transcript is drawn when the cell is first opened
    this.replayingEarlier = false;
    this.turnStart = null;     // when the current turn started (ms)
    this.turnTools = 0;        // top-level tool calls in the current turn
    this.currentTool = null;   // { id, name, summary } of the latest top-level tool still running
    this.statusAnswer = null;  // { text, at, percent, asking } from the Sitrep button
    this.replaying = false;    // loadHistory is replaying the transcript
    this.live = null;        // { msgId, blocks: Map<index, {item, md, text}> } for streamed text
    this.renderTimer = null;
    this.stickToBottom = true;
    this.closing = false;
    this.buildDom();
  }

  // ---------- DOM ----------

  buildDom() {
    const el = $('#cell-template').content.firstElementChild.cloneNode(true);
    this.el = el;
    this.msgs = el.querySelector('.messages');
    this.prompts = el.querySelector('.prompts');
    this.promptsBar = el.querySelector('.prompts-bar');
    this.input = el.querySelector('textarea');
    this.modelBtn = el.querySelector('.act-model');
    this.mcpBtn = el.querySelector('.act-mcp');
    this.apiBtn = el.querySelector('.act-api');
    this.keyBtn = el.querySelector('.act-apikey');
    this.attachEl = el.querySelector('.attachments');
    this.metaEl = el.querySelector('.meta');
    this.stopBtn = el.querySelector('.act-stop');
    this.titleEl = el.querySelector('.cell-title');
    this.detailBtn = el.querySelector('.act-detail');
    this.progressBtn = el.querySelector('.act-progress');
    this.progressEl = el.querySelector('.progress-panel');
    this.taskEl = this.progressBtn.querySelector('.btn-count');
    this.waitBtn = el.querySelector('.act-waiting');
    this.catchBtn = el.querySelector('.act-catchup');
    this.waitEl = el.querySelector('.waiting-view');
    this.waitBody = el.querySelector('.wv-body');
    this.deputyEl = el.querySelector('.deputy-view'); // the deputy's live view (deputy.js), in place of its chat
    this.deputyChat = false;       // the user switched the deputy's cell to its chat
    this.loader = null;            // the waiting view's current loader, a fresh one each time the view opens
    this.composerEl = el.querySelector('.composer');
    // The tray: the docked sessions this one started, listed above the composer (in the waiting view
    // while that shows) instead of the dock. Each is its bare header, and a question or permission it
    // asks opens under it, to answer without opening the session (layout.js fills it).
    this.trayText = h('span', { class: 'tray-text' });
    this.trayWaiting = h('span', { class: 'tray-waiting' });
    this.trayToggle = h('button', { class: 'link-btn tray-toggle', type: 'button' });
    this.trayList = h('div', { class: 'tray-list' });
    this.trayEl = h('div', { class: 'kids-tray hidden', role: 'region', 'aria-label': 'Sessions it started' },
      h('div', { class: 'tray-head' }, icon('type-hierarchy-sub'), this.trayText, this.trayWaiting, h('span', { class: 'spacer' }), this.trayToggle),
      this.trayList);
    this.composerEl.before(this.trayEl);
    this.stateEl = el.querySelector('.cell-state');
    this.codeBtn = el.querySelector('.act-code');
    this.collapseBtn = el.querySelector('.act-collapse');
    this.ctxBtn = el.querySelector('.act-context');
    this.cacheEl = el.querySelector('.cache-age');
    this.busyChip = el.querySelector('.act-busysend');
    this.missingBar = el.querySelector('.missing-bar');
    this.afkBtn = el.querySelector('.act-afk');
    this.orchBtn = el.querySelector('.act-orch');
    this.groupBtn = el.querySelector('.act-group');

    el.style.setProperty('--proj', this.color);
    for (const name of el.querySelectorAll('.proj-name, .cell-project .sweep-name')) name.textContent = baseName(this.colorCwd || this.cwd) || this.cwd;
    el.querySelector('.cell-path').textContent = this.cwd;
    if (this.backend === 'hermes') hermesDecorate(this);
    if (this.backend === 'codex') codexDecorate(this);
    if (this.backend === 'cloud') cloudDecorate(this);
    this.renderMode();
    this.renderBusySend();
    this.setTitle(this.title);
    this.applyDetail();
    this.applyProgressView();
    this.applyWaitingMode();
    this.applyCatchUpButton();
    this.applyCollapsed();
    this.applyOrch();
    this.applyGroup();
    this.applyMissing();
    this.stateEl.textContent = stateOf(this)[1];
    this.renderCodeButton();
    this.updateModelLabel();
    this.renderContext();
    this.renderRemote();
    this.renderApi();
    this.renderAfk();
    // Who started whom: a link to the starter on a session another one started, and a count of the
    // sessions it started on a starter (renderLineage keeps both current).
    this.parentEl = h('button', { class: 'cell-parent hidden', type: 'button' });
    this.parentEl.addEventListener('click', e => {
      e.stopPropagation();
      const parent = this.parentCell();
      if (parent) revealCell(parent);
    });
    this.kidsEl = h('button', { class: 'cell-kids hidden', type: 'button', 'aria-haspopup': 'menu' }, icon('type-hierarchy-sub'), h('span', { class: 'n' }));
    this.kidsEl.addEventListener('click', e => { e.stopPropagation(); openMenu(this.kidsEl, this, menuEl => buildKidsMenu(menuEl, this)); });
    el.querySelector('.cell-project').after(this.parentEl);
    this.stateEl.before(this.kidsEl);
    if (this.spawnedBy) el.classList.add('spawned');
    if (this.initialDraft) {
      this.input.value = this.initialDraft;
      autoGrow(this.input);
    }

    // A press in the tray belongs to the session its row stands for (trayRow), which takes the focus:
    // keys then never reach the starter, and none act on a docked session.
    el.addEventListener('mousedown', e => { if (!e.target.closest('.kids-tray')) focusCell(this, false); });
    this.trayToggle.addEventListener('click', e => {
      e.stopPropagation();
      const kids = this.childCells();
      const dock = kids.some(c => !c.collapsed); // some are open: dock them all; else open them all
      for (const c of kids) if (c.collapsed !== dock) collapseCell(c, dock);
    });
    const head = el.querySelector('.cell-head');
    // A collapsed cell opens on a click anywhere in its header except its buttons.
    head.addEventListener('click', e => {
      if (this.collapsed && !e.target.closest('button, .cell-rename')) collapseCell(this, false);
    });
    head.addEventListener('dblclick', e => {
      if (Date.now() - this.expandedAt < 600) return; // the first click of this double-click expanded the cell
      if (!e.target.closest('button, .cell-title, .cell-rename, .cell-project, .cell-parent, .cell-kids')) toggleMaximize(this);
    });
    this.titleEl.addEventListener('click', () => { if (!this.collapsed) this.startRename(); });
    const proj = el.querySelector('.cell-project');
    proj.title = 'Change the project colour';
    proj.addEventListener('click', e => {
      if (this.collapsed) return; // the click opens the cell instead
      e.stopPropagation();
      openMenu(proj, this, menuEl => buildColorMenu(menuEl, this.colorCwd || this.cwd));
    });
    this.detailBtn.addEventListener('click', () => this.setDetail(this.detail % 3 + 1));
    this.progressBtn.addEventListener('click', () => this.setProgressView(!this.progressView));
    this.waitBtn.addEventListener('click', () => this.setWaitingMode(!this.wmArmed));
    this.catchBtn.addEventListener('click', () => this.setCatchUp(!this.catchUp));
    // Any click or key in the cell counts as the user being here: no waiting-mode offer then (checkWaitNudge).
    for (const type of ['pointerdown', 'keydown']) el.addEventListener(type, () => { this.touchedAt = Date.now(); }, true);
    // Catch-up mode's "where you left off": a wheel counts too, as reading often is only scrolling.
    for (const type of ['pointerdown', 'keydown', 'wheel']) el.addEventListener(type, () => catchupTouch(this, Date.now()), { capture: true, passive: true });
    // Done: the big check turns into a chat bubble on hover, and a click shows the chat (as Show chat does).
    el.querySelector('.wv-check').addEventListener('click', () => { if (this.wmDone) this.setWaitingMode(false); });
    wireButtonDrag(el.querySelector('.cell-head'));
    const moreBtn = el.querySelector('.act-more');
    moreBtn.addEventListener('click', e => { e.stopPropagation(); openMenu(moreBtn, this, menuEl => buildMoreMenu(menuEl, this)); });
    el.querySelector('.act-max').addEventListener('click', () => toggleMaximize(this));
    el.querySelector('.act-popout').addEventListener('click', () => togglePopout(this));
    this.orchBtn.addEventListener('click', () => toggleOrch(this));
    this.groupBtn.addEventListener('click', e => { e.stopPropagation(); openMenu(this.groupBtn, this, menuEl => buildGroupMenu(menuEl, this)); });
    wireCellDrag(this);
    el.querySelector('.act-close').addEventListener('click', e => this.requestClose(e.currentTarget));
    el.querySelector('.act-terminal').addEventListener('click', () => invoke('open_terminal', { path: this.cwd }).catch(err => this.notice(String(err), true)));
    el.querySelector('.act-reveal').addEventListener('click', () => invoke('reveal_folder', { path: this.cwd }).catch(err => this.notice(String(err), true)));
    this.codeBtn.addEventListener('click', () => this.openInCode());
    this.codeBtn.addEventListener('contextmenu', e => { e.preventDefault(); this.openCodeMenu(); });
    this.collapseBtn.addEventListener('click', () => collapseCell(this, !this.collapsed));
    this.ctxBtn.addEventListener('click', e => this.compact(e.shiftKey));
    this.ctxBtn.addEventListener('mouseenter', () => showContextPop(this));
    this.ctxBtn.addEventListener('mouseleave', hideContextPop);
    this.ctxBtn.addEventListener('focus', () => showContextPop(this));
    this.ctxBtn.addEventListener('blur', hideContextPop);
    this.busyChip.addEventListener('click', () => this.setBusySend(this.busySendMode() === 'steer' ? 'queue' : 'steer'));
    // Right-click the header: this session's own permissions and Remote Control.
    head.addEventListener('contextmenu', e => {
      if (e.defaultPrevented || e.target.closest('.cell-rename')) return; // the VS Code button has its own menu
      e.preventDefault();
      openMenu(this.titleEl, this, menuEl => buildSessionMenu(menuEl, this), { x: e.clientX, y: e.clientY });
    });
    this.handoffBtn = el.querySelector('.act-handoff');
    this.handoffBtn.addEventListener('click', () => this.writeHandoff());
    this.afkBtn.addEventListener('click', () => openMenu(this.afkBtn, this, menuEl => buildAfkMenu(menuEl, this)));
    el.querySelector('.act-locate').addEventListener('click', () => this.locateFolder());
    el.querySelector('.act-drop').addEventListener('click', () => closeCell(this));
    el.querySelector('.act-send').addEventListener('click', () => this.submit());
    this.stopBtn.addEventListener('click', () => this.interrupt());
    this.modelBtn.addEventListener('click', () => openMenu(this.modelBtn, this, menuEl => this.buildModelMenu(menuEl)));
    this.apiBtn.addEventListener('click', () => openMenu(this.apiBtn, this, menuEl => this.buildApiMenu(menuEl)));
    this.keyBtn.addEventListener('click', () => this.toggleApiKeyed());
    this.mcpBtn.addEventListener('click', () => {
      openMenu(this.mcpBtn, this, menuEl => this.buildMcpMenu(menuEl));
      if (menuState.anchor === this.mcpBtn) this.loadMcp();
    });
    this.input.addEventListener('paste', e => {
      const data = e.clipboardData;
      const files = [...((data && data.files) || [])].filter(f => f.type.startsWith('image/'));
      if (!files.length) return;
      if (!data.types.includes('text/plain')) e.preventDefault();
      this.addImages(files);
    });
    el.addEventListener('dragover', e => {
      if (!e.dataTransfer || !e.dataTransfer.types.includes('Files')) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      el.classList.add('drag-over');
    });
    el.addEventListener('dragleave', e => {
      if (!el.contains(e.relatedTarget)) el.classList.remove('drag-over');
    });
    el.addEventListener('drop', e => {
      el.classList.remove('drag-over');
      if (!e.dataTransfer || !e.dataTransfer.files.length) return;
      e.preventDefault();
      if (this.collapsed) this.setCollapsed(false);
      focusCell(this, true);
      this.addImages([...e.dataTransfer.files]);
    });

    this.input.addEventListener('keydown', e => {
      if (slashKeydown(this, e)) return;
      if (wrapKeydown(this.input, e)) return;
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        this.submit();
      }
    });
    this.input.addEventListener('input', () => {
      autoGrow(this.input);
      slashUpdate(this);
      saveState(); // the unsent text is kept in board.json
    });
    this.input.addEventListener('blur', () => slashClose(this));
    this.input.addEventListener('click', () => slashUpdate(this)); // the caret moved into or out of a "/name"
    this.input.addEventListener('keyup', e => { if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') slashUpdate(this); });
    this.msgs.addEventListener('scroll', () => {
      if (this.chatHidden) return; // a hidden scroller reads as scrolled to the bottom
      const m = this.msgs;
      this.stickToBottom = m.scrollHeight - m.scrollTop - m.clientHeight < 40;
      if (this.catchUp && !this.cuFrame) this.cuFrame = this.frame(() => { this.cuFrame = 0; catchupScroll(this); });
    });
    this.msgs.addEventListener('click', onLinkClick);
    this.msgs.addEventListener('click', onCodeCopyClick);
    this.msgs.addEventListener('click', e => onCodeActionClick(e, this));
    this.msgs.addEventListener('click', onImageClick);
    this.attachEl.addEventListener('click', onImageClick);
    this.promptsBar.addEventListener('click', () => this.setPromptsMin(!this.promptsMin));
    this.prompts.addEventListener('click', onLinkClick);
    this.prompts.addEventListener('click', onCodeCopyClick);
    this.prompts.addEventListener('click', e => onCodeActionClick(e, this));
    for (const area of [this.msgs, this.prompts]) {
      area.addEventListener('mouseup', e => autoCopySelection(e, area));
      // Ctrl+C: the same clean HTML as auto-copy, not the browser's copy with the dark theme's colours inlined.
      area.addEventListener('copy', e => {
        if (e.target.closest && e.target.closest('textarea, input')) return;
        const sel = area.ownerDocument.getSelection(); // a pop-out's own selection when the cell is popped out
        const html = selectionHtml(sel);
        if (!html || !e.clipboardData) return;
        e.preventDefault();
        e.clipboardData.setData('text/plain', sel.toString());
        e.clipboardData.setData('text/html', html);
      });
    }
  }

  append(node, parent) {
    if (!parent && node.classList && node.classList.contains('item')) {
      // When it was written (catch-up mode's "new"), and the task in progress then (the task band's jumps).
      if (!node.dataset.ts) node.dataset.ts = String(this.replaying && this.msgTs ? this.msgTs : Date.now());
      if (this.curTask) {
        node.dataset.task = this.curTask;
        const n = this.taskNumber(this.curTask);
        if (n) node.dataset.tn = String(n);
      }
    }
    (parent || this.msgs).append(node);
    if (!parent) catchupAppended(this, node);
    this.scheduleScroll();
    return node;
  }

  /**
   * The next animation frame of the window this cell is in: a popped-out cell draws in its own
   * window's frames, which keep coming while HQ's window is minimized (popout.js).
   */
  frame(fn) {
    return viewOf(this).requestAnimationFrame(fn);
  }

  /** Reading scrollHeight forces a layout, so a burst of new items scrolls once, in the next frame. */
  scheduleScroll() {
    if (this.scrollFrame || !this.stickToBottom || this.chatHidden) return;
    this.scrollFrame = this.frame(() => {
      this.scrollFrame = 0;
      this.scroll();
    });
  }

  scroll() {
    if (this.stickToBottom) this.msgs.scrollTop = this.msgs.scrollHeight;
  }

  /**
   * Items off screen are sized by an estimate (content-visibility), so the real bottom moves
   * while the ones near it are laid out: scroll again, a few frames, until it holds.
   */
  pinToBottom(frames = 90, steady = 0) {
    const m = this.msgs;
    m.scrollTop = 1e9;
    if (frames <= 0) return;
    this.frame(() => {
      if (!this.stickToBottom || this.chatHidden) return;
      const gap = m.scrollHeight - m.scrollTop - m.clientHeight;
      // Done once the bottom has held for a few frames in a row.
      if (gap <= 2 && steady >= 3) return;
      this.pinToBottom(frames - 1, gap <= 2 ? steady + 1 : 0);
    });
  }

  notice(text, isError) {
    return this.append(h('div', { class: `item notice${isError ? ' error' : ''}`, text }));
  }

  // ---------- title and view ----------

  /** The name shown for the session: the user's rename, else Claude's title or the first prompt. */
  displayTitle() {
    return this.customTitle || this.title;
  }

  setTitle(title) {
    this.title = title || '';
    this.renderTitle();
  }

  renderTitle() {
    const name = this.displayTitle();
    this.titleEl.textContent = name || 'New session';
    this.titleEl.classList.toggle('placeholder', !name);
    this.el.querySelector('.cell-head').title = name ? `${this.cwd}\n${name}` : this.cwd;
    renderSidebar();
    for (const c of app.cells) if (c.spawnedBy === this.hqId) c.renderLineage(); // their link shows this name
  }

  /** The open session that started this one, if any. */
  parentCell() {
    return this.spawnedBy ? app.cells.find(c => c.hqId === this.spawnedBy) || null : null;
  }

  /** The open sessions this one started. */
  childCells() {
    return app.cells.filter(c => c.spawnedBy === this.hqId);
  }

  /** The starter link on a started session and the started-sessions count on a starter. */
  renderLineage() {
    const parent = this.parentCell();
    this.parentEl.classList.toggle('hidden', !this.spawnedBy);
    if (this.spawnedBy) {
      const name = parent ? parent.displayTitle() || 'New session' : 'a closed session';
      this.parentEl.textContent = `↳ ${name}`;
      this.parentEl.disabled = !parent;
      this.parentEl.title = parent ? `Started by "${name}" (${baseName(parent.cwd) || parent.cwd}) through HQ's tools. Click to go to it.`
        : `Started by a session that is now closed (${this.spawnedBy})`;
    }
    const kids = this.childCells();
    this.kidsEl.classList.toggle('hidden', !kids.length);
    this.kidsEl.querySelector('.n').textContent = kids.length ? String(kids.length) : '';
    this.kidsEl.classList.toggle('attention', kids.some(c => c.pending.size > 0));
    this.kidsEl.title = `Started ${kids.length} session${kids.length === 1 ? '' : 's'}. Click to list them.`;
    // A steady amber edge while one of them waits on the user: they sit in the tray, out of sight of the grid.
    const waiting = kids.filter(c => c.pending.size > 0).length;
    this.el.classList.toggle('kid-waiting', waiting > 0);
    this.trayText.textContent = `Started ${kids.length} session${kids.length === 1 ? '' : 's'}`;
    this.trayWaiting.textContent = waiting ? `· ${waiting} waiting on you` : '';
    this.trayToggle.textContent = kids.some(c => !c.collapsed) ? 'Dock all' : 'Open all';
    this.trayToggle.title = kids.some(c => !c.collapsed) ? 'Dock every session it started into this tray' : 'Open every session it started in the grid';
    this.trayEl.classList.toggle('attention', waiting > 0);
    this.trayEl.classList.toggle('hidden', !this.trayList.children.length);
    for (const c of kids) c.renderTrayRow();
    renderOrchHead(this, kids, waiting);
  }

  /** The row standing for this session in its starter's tray: its state, and its prompts while it is there. */
  trayRow() {
    if (!this.trayRowEl) {
      this.trayDot = h('span', { class: 'tray-dot' });
      this.trayName = h('span', { class: 'tray-name' });
      this.trayState = h('span', { class: 'tray-state' });
      this.trayRowEl = h('div', { class: 'tray-row' },
        h('button', { class: 'tray-row-head', type: 'button', onclick: () => revealCell(this) }, this.trayDot, this.trayName, this.trayState));
      this.trayRowEl.addEventListener('mousedown', () => focusCell(this, false));
    }
    this.renderTrayRow();
    return this.trayRowEl;
  }

  renderTrayRow() {
    if (!this.trayRowEl) return;
    const [cls, label] = stateOf(this);
    this.trayRowEl.className = `tray-row${cls ? ` ${cls}` : ''}`;
    this.trayName.textContent = this.displayTitle() || 'New session';
    this.trayState.textContent = label;
    this.trayRowEl.firstChild.title = `Open "${this.trayName.textContent}" (${this.agent})`;
  }

  /** A session in its starter's tray asks its questions there; back in the grid or the dock, in its own cell. */
  placePrompts(inTray) {
    if (inTray) {
      if (this.prompts.parentElement !== this.trayRowEl) this.trayRow().append(this.prompts);
    } else if (this.prompts.parentElement !== this.el) {
      this.promptsBar.after(this.prompts);
    }
  }

  /** The tray sits above the composer, or at the foot of the waiting view while that shows. */
  placeTray() {
    if (this.wmView) {
      if (this.trayEl.parentElement !== this.waitEl) this.waitEl.append(this.trayEl);
    } else if (this.trayEl.nextElementSibling !== this.composerEl) {
      this.composerEl.before(this.trayEl);
    }
  }

  startRename() {
    if (this.renaming || !this.titleEl.isConnected) return;
    this.renaming = true;
    const field = h('input', { class: 'cell-rename', type: 'text', value: this.displayTitle(), placeholder: 'Session name', spellcheck: 'false', maxlength: '120' });
    this.titleEl.replaceWith(field);
    field.focus();
    field.select();
    let done = false;
    const finish = save => {
      if (done) return;
      done = true;
      this.renaming = false;
      field.replaceWith(this.titleEl);
      if (save) this.rename(field.value);
    };
    field.addEventListener('keydown', e => {
      e.stopPropagation(); // keeps Esc from stopping Claude and Ctrl+W from closing the cell
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(false); this.input.focus(); }
    });
    field.addEventListener('blur', () => finish(true));
  }

  /** An empty name keeps the old one: Claude has no way to clear a session's name. */
  rename(text) {
    const name = text.replace(/\s+/g, ' ').trim();
    if (!name || name === this.displayTitle()) return;
    this.customTitle = name;
    this.renamePending = true;
    this.renderTitle();
    saveState();
    this.syncTitle();
  }

  /**
   * Saves a rename in Claude's transcript, so VS Code and `claude --resume` show it too, or asks
   * Claude to title a session that only has its first prompt as a name. Both need a running
   * process and a session Claude has written to disk. A title is asked for when each turn starts
   * (Claude answers beside a running turn, so a long first turn gets its title within seconds);
   * both are tried again after each turn.
   */
  async syncTitle() {
    if (this.quiet) return; // replaying: applyReplay asks once at the end
    if (this.proc == null || !this.sessionId || this.fork) return;
    if (this.renamePending) {
      const name = this.customTitle;
      const reply = await this.control({ subtype: 'rename_session', title: name, source: 'host', session_id: this.sessionId });
      if (reply && reply.subtype === 'success' && this.customTitle === name) {
        this.renamePending = false;
        saveState();
      }
      return;
    }
    if (this.customTitle || this.aiTitle || this.titleTries >= 4) return;
    const description = this.promptText || this.title;
    if (!description || description === this.titleAsked) return;
    this.titleAsked = description;
    this.titleTries++; // Claude gives no title to a prompt like "hi", so each later prompt asks again with more text
    const reply = await this.control({ subtype: 'generate_session_title', description, persist: true });
    if (!reply || reply.subtype !== 'success') this.titleAsked = ''; // failed, so the same text may be asked again
    const title = reply && reply.subtype === 'success' && reply.response && reply.response.title;
    if (typeof title === 'string' && title.trim()) {
      this.aiTitle = true;
      this.setTitle(firstLine(title.trim(), 120));
      saveState();
    }
  }

  /** Title lines replayed from Claude's transcript: a rename made anywhere, or Claude's own title. */
  onTitleLine(m) {
    if (m.type === 'custom-title' && typeof m.customTitle === 'string' && m.customTitle.trim()) {
      if (!this.renamePending) this.customTitle = m.customTitle.trim();
    } else if (m.type === 'ai-title' && typeof m.aiTitle === 'string' && m.aiTitle.trim()) {
      this.title = m.aiTitle.trim();
      this.aiTitle = true;
    }
  }

  /** Sets how much of the chat shows: 1 everything, 2 no tool calls, 3 only prompts and replies. */
  setDetail(level) {
    this.detail = [1, 2, 3].includes(level) ? level : 2;
    this.applyDetail();
    this.scroll();
    saveState();
  }

  applyDetail() {
    for (const n of [1, 2, 3]) this.el.classList.toggle(`detail-${n}`, this.detail === n);
    const [now, next] = DETAIL_LEVELS[this.detail];
    this.detailBtn.classList.toggle('on', this.detail !== app.settings.defaultDetail); // lit when off the default
    this.detailBtn.dataset.level = this.detail;
    this.detailBtn.title = `Showing ${now}. Click to show ${next}.`;
    if (this.catchUp && this.cuBar) catchupScroll(this); // what is lit depends on which messages show
  }

  /** Fades the chat and shows Claude's task list, what it is doing now, and its background work. */
  setProgressView(on) {
    this.progressView = on;
    this.applyProgressView();
    if (!on) this.scroll();
    saveState();
  }

  /** Catch-up mode (catchup.js). Turning it on also opens the task band when a task list is under way, so you see which task you are reading. */
  setCatchUp(on) {
    this.catchUp = on;
    if (on && !this.progressView && this.taskItems().length && !this.tasksStale) this.setProgressView(true);
    this.applyCatchUpButton();
    if (on) catchupStart(this);
    else catchupApply(this);
    this.renderProgress();
    saveState();
  }

  applyCatchUpButton() {
    this.catchBtn.classList.toggle('on', this.catchUp);
    this.catchBtn.title = this.catchUp ? 'Catch-up mode is on: new messages are lit and the rest fade. Click to turn it off.'
      : 'Catch-up mode: light what is new or being read, fade the rest';
  }

  applyProgressView() {
    this.el.classList.toggle('progress-view', this.progressView);
    this.progressBtn.classList.toggle('on', this.progressView);
    this.progressBtn.title = this.progressView ? 'Back to the chat' : 'Show progress: task list and current work';
    this.renderProgress();
  }

  /**
   * Hides the chat and leaves the header in the dock under the grid. The header keeps every
   * status cue (dot, sweep, glow, background badge, task bar), and names the state in words.
   */
  setCollapsed(on) {
    if (this.collapsed === on) return;
    if (on) {
      this.savedScroll = this.wmView ? [this.wmTop, this.wmStick] : [this.msgs.scrollTop, this.stickToBottom];
      if (app.maximized === this) app.maximized = null;
      if (menuState.cell === this) closeMenu();
    }
    this.collapsed = on;
    this.applyCollapsed();
    layout();
    if (!on) {
      this.expandedAt = Date.now();
      if (this.cache) this.renderCache(); // the ticker skipped it while collapsed
      autoGrow(this.input); // a draft restored while the cell was collapsed
      if (this.historyPending) {
        this.historyPending = false;
        this.loadHistory();
      }
      if (this.live) this.scheduleLiveRender(); // text that arrived while collapsed was not drawn
      // Text that arrived while hidden did not scroll, so land where the user left, or at the bottom.
      const [top, stick] = this.savedScroll || [0, true];
      this.stickToBottom = stick;
      if (stick) this.pinToBottom();
      else this.msgs.scrollTop = top;
    }
    saveState();
  }

  applyCollapsed() {
    this.el.classList.toggle('collapsed', this.collapsed);
    this.collapseBtn.querySelector('.codicon').className = `codicon codicon-${this.collapsed ? 'chrome-restore' : 'chrome-minimize'}`;
    this.collapseBtn.title = keyLabel(this.collapsed ? 'Expand (Ctrl+Shift+M)' : 'Collapse to the dock (Ctrl+Shift+M)');
  }

  /** The pin button: lit while the session has an orchestrator column of its own. */
  applyOrch() {
    this.el.classList.toggle('orch', this.orch);
    this.orchBtn.classList.toggle('on', this.orch);
    this.orchBtn.querySelector('.codicon').className = `codicon codicon-${this.orch ? 'pinned' : 'pin'}`;
    this.orchBtn.title = this.orch ? 'Unpin: back among the other sessions' : 'Pin as an orchestrator: a full-height column of its own, with the sessions it starts in its tray';
  }

  /** A group's cells are ringed in the group's colour (style.css, .cell.grouped). */
  applyGroup() {
    this.el.classList.toggle('grouped', !!this.group);
    if (this.group) this.el.style.setProperty('--group', groupColor(this.group));
    else this.el.style.removeProperty('--group');
    this.groupBtn.classList.toggle('on', !!this.group);
    this.groupBtn.title = this.group ? 'Group: move to another or leave' : 'Group with another session';
  }

  // ---------- VS Code ----------

  /** Opens the workspace picked for this folder (right-click the button), else the folder itself. */
  async openInCode() {
    const workspace = workspaceFor(this.cwd);
    if (workspace) {
      try {
        await invoke('open_in_vscode', { path: workspace });
        return;
      } catch (err) {
        this.notice(`Could not open ${baseName(workspace)}: ${err}. Opened the folder instead. Right-click the VS Code button to pick another workspace.`, true);
      }
    }
    invoke('open_in_vscode', { path: this.cwd }).catch(err => this.notice(String(err), true));
  }

  renderCodeButton() {
    const workspace = workspaceFor(this.cwd);
    this.codeBtn.classList.toggle('linked', !!workspace);
    this.codeBtn.title = workspace
      ? `Open ${baseName(workspace)} in VS Code\nRight-click to change the workspace`
      : 'Open folder in VS Code\nRight-click to pick a workspace';
  }

  openCodeMenu() {
    openMenu(this.codeBtn, this, menuEl => this.buildCodeMenu(menuEl));
    if (menuState.anchor !== this.codeBtn) return;
    this.workspaceFiles = null;
    // Workspaces often sit together in one folder, so wherever one was picked is searched too.
    invoke('find_workspaces', { path: this.cwd, dirs: workspaceDirs() }).catch(() => []).then(files => {
      this.workspaceFiles = Array.isArray(files) ? files : [];
      if (menuState.anchor === this.codeBtn) refreshMenu();
    });
  }

  buildCodeMenu(menuEl) {
    const current = workspaceFor(this.cwd);
    const files = [...(this.workspaceFiles || [])];
    if (current && !files.some(f => projectKey(f.path) === projectKey(current))) files.unshift({ path: current, includesFolder: false });
    const option = (path, name, desc) => {
      const checked = path ? projectKey(path) === projectKey(current || '') : !current;
      return h('button', { class: `menu-item${checked ? ' checked' : ''}`, title: path || this.cwd, onclick: () => { closeMenu(); setWorkspace(this.cwd, path); } },
        icon(checked ? 'check' : 'blank'),
        h('span', { class: 'menu-main' }, h('span', { class: 'name', text: name }), h('span', { class: 'desc', text: desc })));
    };
    menuEl.append(h('div', { class: 'menu-title', text: 'The VS Code button opens' }));
    menuEl.append(option(null, 'This folder', this.cwd));
    for (const f of files) menuEl.append(option(f.path, baseName(f.path), f.includesFolder ? `Includes this folder · ${parentDir(f.path)}` : parentDir(f.path)));
    if (!this.workspaceFiles) menuEl.append(h('div', { class: 'menu-note', text: 'Looking for workspace files…' }));
    menuEl.append(h('button', { class: 'menu-item', onclick: () => { closeMenu(); this.chooseWorkspace(); } },
      icon('folder-opened'), h('span', { class: 'menu-main' }, h('span', { class: 'name', text: 'Choose a workspace file…' }))));
    menuEl.append(h('div', { class: 'menu-note', text: 'Applies to every session in this folder.' }));
  }

  async chooseWorkspace() {
    const current = workspaceFor(this.cwd);
    const dir = current ? parentDir(current) : workspaceDirs()[0] || this.cwd;
    const path = await invoke('pick_workspace', { dir }).catch(() => null);
    if (path) setWorkspace(this.cwd, path);
  }

  // ---------- progress ----------

  /** Picks the line over the prompt box: compaction or the wrap-up allowance when either is on, else the next verb. */
  nextBusyWord() {
    this.busyWord = this.compacting ? 'Compacting the conversation…'
      : this.wrapUp ? (this.wrapUp.credits ? 'Usage limit reached · continuing on usage credits…' : 'Usage limit reached · wrapping up…')
      : nextBusyVerb(this.busyWord);
    for (const el of this.el.querySelectorAll('.busy-word')) el.textContent = this.busyWord;
    this.syncWaitingBusy();
  }

  /** The waiting view shows the busy line plain: no star, no trailing ellipsis. It also runs while background work does. */
  syncWaitingBusy() {
    const el = this.el.querySelector('.wv-busy');
    if (!el) return;
    if (this.wmDone) { el.textContent = 'Done'; return; }
    if (!this.busyWord && (this.bgTasks.length || this.hasOpenTasks())) this.busyWord = nextBusyVerb('');
    el.textContent = this.busyWord.replace(/(…|\.\.\.)$/, '');
  }

  /**
   * The wrap-up allowance: when the plan's 5-hour limit is hit mid-reply, Claude Code (2.1.277+) gets a small
   * allowance to finish the reply instead of stopping dead. It is automatic; the CLI asks for it and tells
   * Claude to wrap up. HQ only shows it, and must not cut the turn short, since a stop ends the allowance.
   * `rateLimitGraceActive` is internal to the CLI and outlives a refused request, so it counts only with a
   * status other than 'rejected' and before `resetsAt` (seconds).
   */
  onRateLimit(info) {
    if (!info || typeof info !== 'object') return;
    const resetsAt = Number(info.resetsAt) * (Number(info.resetsAt) < 1e12 ? 1000 : 1);
    if (info.status === 'rejected' && Number.isFinite(resetsAt) && resetsAt > Date.now()) this.limitResetAt = resetsAt;
    notePlanLimit(info);
    // An event about another window (weekly, overage) says nothing about the 5-hour wrap-up; it must not end it.
    if (info.rateLimitGraceActive !== true && info.rateLimitType && info.rateLimitType !== 'five_hour') return;
    const grace = info.rateLimitGraceActive === true && info.status !== 'rejected'
      && !(Number.isFinite(resetsAt) && resetsAt > 0 && resetsAt < Date.now());
    this.setWrapUp(grace ? { credits: info.overageStatus === 'allowed' || info.overageStatus === 'allowed_warning' } : null);
  }

  setWrapUp(state) {
    const was = this.wrapUp;
    this.wrapUp = state;
    if (!was && state && this.status === 'running') {
      this.notice(state.credits ? 'Usage limit reached: Claude is finishing this reply, then continuing on usage credits.'
        : 'Usage limit reached: Claude is using its wrap-up allowance to finish this reply. Stopping it now ends the allowance.');
    }
    if (!!was !== !!state || (was && state && was.credits !== state.credits)) {
      this.el.classList.toggle('wrapping-up', !!state);
      if (this.status === 'running') this.nextBusyWord();
    }
  }

  /** A new turn restarts the clock and sets aside a task list that was already finished. */
  startTurn() {
    this.nextBusyWord();
    this.turnStart = Date.now();
    this.wmNews = false;
    this.limitHit = false;
    this.turnTools = 0;
    this.currentTool = null;
    this.sealTasks();
  }

  /** A task list that is all done belongs to the last prompt: the next task starts a new one. */
  sealTasks() {
    const list = this.taskItems();
    if (list.length && list.every(t => t.status === 'completed')) this.tasksStale = true;
  }

  hasOpenTasks() {
    return this.taskItems().some(t => t.status !== 'completed' && t.status !== 'deleted');
  }

  taskItems() {
    return [...this.tasks.values(), ...this.taskCreates.values()];
  }

  /** taskItems() with keys: "gen:id", or "gen:c:<tool id>" for a task whose id is not known yet. */
  taskEntries() {
    return [...[...this.tasks].map(([id, t]) => [`${this.taskGen}:${id}`, t]),
      ...[...this.taskCreates].map(([id, t]) => [`${this.taskGen}:c:${id}`, t])];
  }

  /** 1-based place of a task in the current list, or 0 for one from an earlier list. */
  taskNumber(key) {
    return this.taskEntries().findIndex(([k]) => k === key) + 1;
  }

  /**
   * Follows Claude's task list the way Claude Code rebuilds it from a transcript: only top-level
   * calls count, a TaskCreate gets its id from its result, and TodoWrite (the older tool, used
   * when CLAUDE_CODE_ENABLE_TASKS=false) sends the whole list each time. HQ starts Claude with
   * CLAUDE_CODE_ENABLE_TODO_TOOLS=1, so newer models get TaskCreate/TaskUpdate too. Shapes checked
   * against Claude Code 2.1.301: TaskCreate {subject, description, activeForm} is answered with
   * "Task #N created successfully: ..."; TaskUpdate is {taskId, status, ...}. Resume replays the
   * same calls, which rebuilds the list. Without the tools the panel relies on Sitrep.
   */
  trackTaskCall(block) {
    const input = block.input || {};
    if (block.name === 'TaskCreate' && typeof input.subject === 'string') {
      if (this.tasksStale) { // the first task after a finished list starts a new list
        this.tasks.clear();
        this.taskCreates.clear();
        this.tasksStale = false;
        this.taskGen++;
        this.curTask = '';
      }
      this.taskCreates.set(block.id, { subject: input.subject, activeForm: input.activeForm || '', status: 'pending' });
    } else if (block.name === 'TaskUpdate') {
      const id = String(input.taskId ?? input.id ?? '');
      if (!id) return;
      this.tasksStale = false;
      if (input.status === 'deleted') {
        this.tasks.delete(id);
      } else {
        const old = this.tasks.get(id);
        this.tasks.set(id, {
          subject: input.subject || (old && old.subject) || `Task ${id}`,
          activeForm: input.activeForm || (old && old.activeForm) || '',
          status: input.status || (old && old.status) || 'pending',
        });
        if (input.status === 'in_progress') this.curTask = `${this.taskGen}:${id}`;
      }
    } else if (block.name === 'TodoWrite' && Array.isArray(input.todos)) {
      if (this.tasksStale) { this.taskGen++; this.curTask = ''; }
      const cur = input.todos.findIndex(t => t && t.status === 'in_progress');
      if (cur >= 0) this.curTask = `${this.taskGen}:${cur}`;
      this.tasks = new Map(input.todos.map((t, i) => [String(i), { subject: t.content || '', activeForm: t.activeForm || '', status: t.status || 'pending' }]));
      this.taskCreates.clear();
      this.tasksStale = false;
    }
  }

  /** TaskCreate's result names the new task: "Task #3 created successfully: …". */
  settleTaskCreate(block) {
    const task = this.taskCreates.get(block.tool_use_id);
    if (!task) return;
    const id = toolResultText(block.content).match(/^Task #(\S+) created successfully/);
    if (!block.is_error && !id) return; // unrecognised reply: keep showing it, as Claude Code does
    this.taskCreates.delete(block.tool_use_id);
    if (id && !this.tasks.has(id[1])) this.tasks.set(id[1], task);
    this.renderProgress();
  }

  /** task_progress: a running agent's latest tool, tool count and summary. */
  onTaskProgress(m) {
    if (!m.task_id) return;
    const u = m.usage || {};
    this.taskProgress.set(String(m.task_id), {
      toolUseId: m.tool_use_id || null,
      description: firstLine(m.description || '', 120),
      toolUses: Number.isFinite(u.tool_uses) ? u.tool_uses : null,
      durationMs: Number.isFinite(u.duration_ms) ? u.duration_ms : null,
      lastTool: typeof m.last_tool_name === 'string' ? m.last_tool_name : '',
      summary: typeof m.summary === 'string' ? firstLine(m.summary, 200) : '',
    });
    this.renderProgress();
  }

  /** Forgets agents that are neither in the background list nor a tool call still running. */
  pruneTaskProgress() {
    for (const [id, p] of this.taskProgress) {
      const t = p.toolUseId && this.tools.get(p.toolUseId);
      if (!this.bgTasks.some(x => x.id === id) && !(t && t.item.classList.contains('pending'))) this.taskProgress.delete(id);
    }
  }

  /** Asks the agent, beside the running turn, for a quick sitrep; it answers without stopping its work. */
  async askStatus() {
    if (this.proc == null || (this.statusAnswer && this.statusAnswer.asking)) return;
    this.statusAnswer = { ...this.statusAnswer, asking: true };
    this.renderProgress();
    const reply = await this.control({ subtype: 'side_question', question: STATUS_QUESTION });
    const r = reply && reply.subtype === 'success' && reply.response;
    let text = r && typeof r.response === 'string' ? r.response.trim() : '';
    let percent = null;
    // Tolerates markdown around the label: "**Progress:** 40%", "Progress - 40%", "# Progress: 40 %".
    const m = text.match(/^[\s>#*_`-]*Progress\b[\s:*_`–—-]*(\d{1,3})\s*%[^\n]*\n?/i);
    if (m) {
      percent = Math.min(100, Number(m[1]));
      text = text.slice(m[0].length).trim();
      // "Nothing in progress" while the turn runs contradicts the status, so show the words without a percentage.
      // Only the label line and the first sentence count: a later "no background work is running" is a detail.
      if (this.status === 'running' && /\b(?:nothing|no (?:task|work|request)s?)\s+(?:is |are |was |currently |actively )*(?:in progress|running|underway|being worked)/i.test(m[0] + text.split(/[.!?](?:\s|$)|\n/, 1)[0])) percent = null;
    }
    const name = this.agent;
    const error = !text && percent == null;
    if (error) text = reply && reply.subtype === 'error' ? `Could not ask: ${reply.error || `rejected by ${name}`}` : `${name} gave no answer.`;
    this.statusAnswer = { text, percent, error, at: Date.now(), asking: false };
    this.renderProgress();
  }

  /** Stops one background agent or shell, or an agent Claude is waiting on; the rest of the turn goes on. */
  async stopTask(id) {
    const key = String(id);
    if (this.proc == null || this.stoppingTasks.has(key)) return;
    this.stoppingTasks.add(key);
    this.renderProgress();
    const epoch = this.epoch;
    const reply = await this.control({ subtype: 'stop_task', task_id: key });
    if (epoch !== this.epoch) return; // /clear started over meanwhile
    this.stoppingTasks.delete(key);
    if (reply && reply.subtype === 'error') this.notice(`Could not stop the task: ${reply.error || 'rejected by Claude'}`, true);
    this.renderProgress();
  }

  /** Redraws at most once per frame: every stream event and task update calls this. */
  renderProgress() {
    // The waiting view counts idle-with-open-tasks as working (syncWaiting), so the CSS cannot tell busy from state-running alone: animate the loader and show the busy word on this.
    this.el.classList.toggle('wm-busy', this.wmView && !this.wmDone && (this.status === 'running' || this.bgTasks.length > 0 || this.hasOpenTasks()));
    if (this.replaying || this.progressFrame) return; // loadHistory draws it once the transcript is in
    this.progressFrame = this.frame(() => {
      this.progressFrame = 0;
      this.drawProgress();
    });
  }

  drawProgress() {
    if (this.replaying) return;
    const list = this.taskItems();
    const live = list.length > 0 && !this.tasksStale;
    const done = list.filter(t => t.status === 'completed').length;
    const active = list.filter(t => t.status === 'in_progress').length;
    const taskPct = list.length ? Math.round(((done + active / 2) / list.length) * 100) : 0;
    const running = this.status === 'running';
    // The progress button shows "3/7" in place of its icon while a task list is under way.
    this.drawTaskLine(list, live && (running || taskPct < 100), done);
    const answer = this.statusAnswer;
    const agent = this.agent;
    const estimate = answer && answer.percent != null && this.turnStart && answer.at >= this.turnStart ? answer.percent : null;
    const pct = live ? taskPct : estimate;
    this.trackPct(pct, live ? Date.now() : answer && answer.at);
    // The waiting-mode header: a ring fills with the percentage, and a chip flags a reply made while work goes on.
    this.el.classList.toggle('has-pct', pct != null);
    if (pct != null) this.el.style.setProperty('--ring', `${pct}%`);
    this.el.classList.toggle('wm-news', this.wmView && this.wmNews);
    const asWaiting = this.wmView; // the waiting view takes the panel's place (the chat is hidden under both)
    if (!this.progressView && !asWaiting) return;

    const waiting = this.pending.size > 0;
    const timing = pct != null ? this.pctTiming(pct) : '';
    const barLabel = live ? `${taskPct}%  ·  ${done} of ${list.length} tasks done${timing}`
      : estimate != null ? `About ${estimate}%  ·  ${agent}'s estimate${timing}`
      : '';

    const ask = h('button', { class: 'btn pv-ask', disabled: this.proc == null || (answer && answer.asking),
      title: this.proc == null ? `${agent} starts when you send a message` : `Asks ${agent} for a quick progress report on what it is doing and what is left, without interrupting it` },
    icon(answer && answer.asking ? 'loading codicon-modifier-spin' : 'comment-discussion'), asWaiting ? (answer && answer.asking ? 'Getting sitrep…' : 'Sitrep') : null);
    if (!asWaiting) ask.className = 'icon-btn pv-ask-icon';
    ask.addEventListener('click', () => this.askStatus());

    // Only buttons here: the panel shows tasks, and the waiting view's loader and busy word already say it is working.
    // The panel's bar sits in this row beside them (filled in below, once it is built).
    const head = h('div', { class: 'pv-head' },
      h('span', { class: 'spacer' }),
      asWaiting && this.wmDone ? h('button', { class: 'btn pv-ask', title: 'Turn waiting mode off and show the chat', onclick: () => this.setWaitingMode(false) }, icon('comment-discussion'), 'Show chat') : ask,
      asWaiting ? null : h('button', { class: 'icon-btn pv-close', title: 'Close', onclick: () => this.setProgressView(false) }, icon('close')));

    let bar = null;
    if (pct != null) { // the waiting view's loader stands in for the indeterminate bar
      const fill = h('span');
      if (pct != null) fill.style.setProperty('--pct', `${pct}%`);
      bar = h('div', { class: 'pv-progress' }, h('div', { class: `pv-bar${pct == null ? ' indeterminate' : ''}` }, fill),
        barLabel ? h('div', { class: 'pv-label', text: barLabel }) : null);
    }

    let now = null;
    // The panel shows only tasks; the tool line was noise in both views.
    if (asWaiting) now = null;
    else if (waiting) now = h('div', { class: 'pv-now' }, icon('bell'), `${agent} needs your answer or permission below.`);

    // The agent's latest words, faded and clamped to three lines; a click shows all of it.
    const said = asWaiting && this.lastSaid;
    const saidEl = said ? h('div', { class: `wv-said${this.lastSaidOpen ? ' open' : ''}${this.wmNews ? ' news' : ''}`,
      title: this.lastSaidOpen ? 'Click to shorten' : `${agent}'s latest message. Click to show all of it.`,
      onclick: e => { if (!e.currentTarget.ownerDocument.getSelection().toString()) { this.lastSaidOpen = !this.lastSaidOpen; this.wmNews = false; this.renderProgress(); } } },
    this.wmNews ? h('span', { class: 'wv-news', text: `${agent} replied · still working in the background` }) : null,
    h('span', { class: 'wv-said-text', text: said.text }), stamp(said.at)) : null;

    let tasks = null;
    if (list.length) {
      const iconFor = { completed: 'pass-filled', in_progress: 'loading codicon-modifier-spin', pending: 'circle-large-outline' };
      const item = t => h('li', { class: t.status },
        icon(iconFor[t.status] || 'circle-large-outline'),
        h('span', { text: t.status === 'in_progress' && t.activeForm ? t.activeForm : t.subject }));
      const stale = this.tasksStale ? ' stale' : '';
      const title = this.tasksStale || asWaiting ? h('div', { class: 'pv-title', text: this.tasksStale ? 'Previous task list' : 'Tasks' }) : null;
      // What is left comes first and the finished ones fold away under it: long lists bury the live task.
      const finished = list.filter(t => t.status === 'completed');
      if (!finished.length) tasks = h('div', { class: 'pv-section' }, title, h('ul', { class: `pv-tasks${stale}` }, list.map(item)));
      else {
        const left = list.filter(t => t.status !== 'completed');
        const open = this.wmDoneOpen;
        tasks = h('div', { class: 'pv-section' }, title,
          left.length ? h('ul', { class: `pv-tasks${stale}` }, left.map(item)) : null,
          h('button', { class: `pv-fold${open ? ' open' : ''}`, title: open ? 'Hide the completed tasks' : 'Show the completed tasks',
            onclick: () => { this.wmDoneOpen = !open; this.renderProgress(); } },
          icon('chevron-right'), `Completed (${finished.length})`),
          open ? h('ul', { class: `pv-tasks done${stale}` }, finished.map(item)) : null);
      }
    }

    const agents = this.bgTasks.map(t => ({ id: t.id, kind: BG_LABELS[t.type] || 'Task', label: t.description, p: this.taskProgress.get(t.id) }));
    for (const [id, p] of this.taskProgress) {
      if (!this.bgTasks.some(t => t.id === id)) agents.push({ id, kind: 'Agent', label: p.description, p });
    }
    const agentsEl = agents.length ? h('div', { class: 'pv-section' },
      h('div', { class: 'pv-title', text: 'Agents and shells' }),
      h('ul', { class: 'pv-agents' }, agents.map(({ id, kind, label, p }) => {
        const detail = p ? [p.lastTool && `last: ${p.lastTool}`, p.toolUses != null && `${p.toolUses} tool uses`,
          p.durationMs != null && formatDuration(p.durationMs)].filter(Boolean).join('  ·  ') : '';
        const stopping = this.stoppingTasks.has(String(id));
        const stop = h('button', { class: 'icon-btn pv-stop', disabled: stopping || this.proc == null,
          title: stopping ? 'Stopping…' : `Stop this ${kind.toLowerCase()}`, onclick: () => this.stopTask(id) }, icon(stopping ? 'loading codicon-modifier-spin' : 'debug-stop'));
        return h('li', { class: `kind-${kind.toLowerCase()}` }, icon(kind === 'Shell' ? 'terminal' : kind === 'Monitor' ? 'eye' : 'hubot'),
          h('div', { class: 'pv-agent-main' },
            h('div', { class: 'pv-agent-name', title: label }, h('span', { class: 'pv-kind', text: kind }), h('span', { class: 'pv-agent-label', text: label })),
            detail ? h('div', { class: 'desc', text: detail }) : null,
            p && p.summary ? h('div', { class: 'desc summary', text: p.summary }) : null), stop);
      }))) : null;

    const answerEl = answer && answer.at ? h('div', { class: 'pv-section' },
      h('div', { class: 'pv-title' }, `${agent} says`, stamp(answer.at)),
      h('div', { class: `pv-answer${answer.error ? ' error' : ''}`, text: answer.text })) : null;

    const empty = !bar && !now && !tasks && !agentsEl && !(asWaiting && (running || saidEl || this.wmDone))
      ? h('div', { class: 'pv-empty', text: running ? 'No task list yet.' : 'No tasks.' }) : null;

    if (!asWaiting) {
      this.drawBand({ list, live, done, pct, estimate, timing, running, now, agentsEl, answerEl });
      return;
    }
    const parts = [bar, head, now, saidEl, tasks, agentsEl, answerEl, empty];
    this.waitBody.replaceChildren(...parts.filter(Boolean));
  }

  /**
   * The task band (the checklist button): a strip across the whole width of the chat, above it.
   * The % and the task in progress lead, a segment per task shows where the list stands, and,
   * unfolded, every task is a card in a grid that wraps to the cell's width. A click on a card or
   * segment scrolls the chat to where that task started. Agents, shells and the sitrep follow.
   */
  drawBand({ list, live, done, pct, estimate, timing, running, now, agentsEl, answerEl }) {
    const agent = this.agent;
    const answer = this.statusAnswer;
    const entries = this.taskEntries();
    const n = list.length;
    const curIdx = entries.findIndex(([, t]) => t.status === 'in_progress');
    const cur = curIdx >= 0 ? entries[curIdx][1] : null;
    const next = entries.find(([, t]) => t.status === 'pending');
    const stale = this.tasksStale;

    const kicker = !n ? (estimate != null ? `${agent}'s estimate${timing}` : 'Tasks')
      : stale ? `Previous task list · ${n} tasks`
      : `${cur ? `Task ${curIdx + 1} of ${n}` : `${n} tasks`} · ${done} done${timing}`;
    const line = cur ? cur.activeForm || cur.subject
      : n && done === n ? `All ${n} tasks done`
      : next ? `Next: ${next[1].subject}`
      : n ? `${n} tasks`
      : estimate != null ? `About ${estimate}% done`
      : running ? 'No task list yet.' : 'No tasks.';

    const ask = h('button', { class: 'icon-btn tb-ask', disabled: this.proc == null || (answer && answer.asking),
      title: this.proc == null ? `${agent} starts when you send a message` : `Asks ${agent} for a quick progress report on what it is doing and what is left, without interrupting it` },
    icon(answer && answer.asking ? 'loading codicon-modifier-spin' : 'comment-discussion'));
    ask.addEventListener('click', () => this.askStatus());
    const fold = n ? h('button', { class: 'icon-btn tb-fold', title: this.bandFolded ? 'Show every task' : 'Fold to one line',
      onclick: () => { this.bandFolded = !this.bandFolded; saveState(); this.renderProgress(); } }, icon(this.bandFolded ? 'chevron-down' : 'chevron-up')) : null;
    const close = h('button', { class: 'icon-btn tb-close', title: 'Close', onclick: () => this.setProgressView(false) }, icon('close'));

    const top = h('div', { class: 'tb-top' },
      pct != null ? h('span', { class: 'tb-pct' }, String(pct), h('small', { text: '%' })) : h('span', { class: 'tb-pct none' }, icon('checklist')),
      h('div', { class: 'tb-now' },
        h('div', { class: 'tb-kicker', text: kicker }),
        h('div', { class: `tb-cur${cur && !stale ? ' live' : ''}`, title: line }, cur && !stale ? h('span', { class: 'tb-spin' }) : null, h('span', { class: 'tb-cur-text', text: line }))),
      h('span', { class: 'spacer' }), ask, fold, close);

    const jump = key => ({ onclick: () => this.jumpToTask(key), title: 'Show where this task started in the chat' });
    let segs = null;
    if (n) {
      segs = h('div', { class: `tb-segs${stale ? ' stale' : ''}` }, entries.map(([key, t]) =>
        h('span', { class: `tb-seg ${t.status}`, 'data-key': key, ...jump(key), title: `${entries.findIndex(([k]) => k === key) + 1}. ${t.subject}` })));
      segs.style.gridTemplateColumns = `repeat(${n}, minmax(0, 1fr))`;
    } else if (estimate != null) {
      const fill = h('span');
      fill.style.setProperty('--pct', `${estimate}%`);
      segs = h('div', { class: 'pv-bar' }, fill);
    }
    const iconFor = { completed: 'check', in_progress: null, pending: null };
    const grid = n && !this.bandFolded ? h('div', { class: `tb-grid${stale ? ' stale' : ''}` }, entries.map(([key, t], i) =>
      h('button', { class: `tb-card ${t.status}`, type: 'button', 'data-key': key, ...jump(key) },
        h('span', { class: 'tb-num' }, iconFor[t.status] ? icon(iconFor[t.status]) : String(i + 1)),
        h('span', { class: 'tb-text', title: t.subject, text: t.status === 'in_progress' && t.activeForm ? t.activeForm : t.subject })))) : null;
    this.bandRead = h('div', { class: 'tb-readrow' });

    this.progressEl.replaceChildren(...[top, segs, this.bandRead, grid, now, agentsEl, answerEl].filter(Boolean));
    this.renderReading();
  }

  /** Catch-up mode: marks the task of the message being read on the band, with its name. */
  renderReading() {
    if (!this.progressEl || !this.bandRead) return;
    const key = this.catchUp ? this.readingTask : '';
    for (const el of this.progressEl.querySelectorAll('[data-key]')) el.classList.toggle('reading', !!key && el.dataset.key === key);
    const num = key ? this.taskNumber(key) : 0;
    const t = num ? this.taskEntries()[num - 1][1] : null;
    // Its name only when it is not the task in progress, which the band's top line already names.
    this.bandRead.replaceChildren(...(t && t.status !== 'in_progress' ? [h('span', { class: 'tb-reading', title: t.subject }, icon('eye'), h('span', { text: `Reading task ${num}: ${t.subject}` }))] : []));
  }

  /** Scrolls the chat to the first message written while a task was in progress. */
  jumpToTask(key) {
    const el = [...this.msgs.children].find(c => c.dataset && c.dataset.task === key && c.offsetHeight);
    if (el) catchupReveal(this, el); // none when its messages are hidden by the detail level, or older than the chat shows
  }

  /** Remembers when the percentage last moved, for pctTiming's "updated" time; a new turn starts over. */
  trackPct(pct, at) {
    if (pct == null || !at) return;
    const t = this.pctTrack;
    if (!t || t.turn !== this.turnStart || pct !== t.pct) this.pctTrack = { turn: this.turnStart, pct, at };
  }

  /** "  ·  updated 13:44": when the percentage last moved. */
  pctTiming(pct) {
    const t = this.pctTrack;
    if (!t || t.pct !== pct) return '';
    return `  ·  updated ${new Date(t.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  }

  /** "3/7" for the header, "3/7 · Creating b.txt" for the sessions list; touches the DOM only when it changes. */
  drawTaskLine(list, show, done) {
    let line = '';
    let side = '';
    if (show) {
      const cur = list.find(t => t.status === 'in_progress');
      const task = cur ? cur.activeForm || cur.subject : '';
      line = `${done}/${list.length}`; // the header keeps just the count; the task is in the panel
      side = `${done}/${list.length}${task ? ` · ${firstLine(task, 140)}` : ''}`;
    }
    if (line !== this.taskLine) {
      this.taskLine = line;
      this.taskEl.textContent = line;
      this.progressBtn.classList.toggle('has-count', !!line);
      this.progressBtn.setAttribute('aria-label', line ? `Tasks done: ${line}` : 'Progress');
    }
    if (side !== this.sideTaskLine) {
      this.sideTaskLine = side;
      renderSidebar();
    }
  }

  // ---------- waiting mode ----------

  /**
   * The waiting-mode offer: a slim bar above the composer once a turn has run WAIT_NUDGE_MS with no
   * click or key in this cell. Once per turn; it goes by itself when the turn ends or waiting mode
   * is turned on another way. Runs on a timer.
   */
  checkWaitNudge() {
    const now = Date.now();
    const due = app.settings.waitNudge && this.status === 'running' && !this.wmArmed && !this.collapsed && !this.closing
      && this.pending.size === 0 && this.turnStart && this.nudgedTurn !== this.turnStart
      && now - this.turnStart >= WAIT_NUDGE_MS && now - (this.touchedAt || 0) >= WAIT_NUDGE_MS;
    if (this.nudgeEl && (this.status !== 'running' || this.wmArmed || this.collapsed || this.pending.size)) this.dropWaitNudge();
    if (!due) return;
    this.nudgedTurn = this.turnStart;
    const answer = yes => {
      this.dropWaitNudge();
      if (yes) {
        changeSetting('waitNudgeNo', 0);
        this.setWaitingMode(true);
        return;
      }
      const nos = (app.settings.waitNudgeNo || 0) + 1;
      changeSetting('waitNudgeNo', nos);
      if (nos >= WAIT_NUDGE_NOS) {
        changeSetting('waitNudge', false);
        changeSetting('waitNudgeNo', 0);
        this.notice(`HQ won't offer waiting mode any more. Turn it back on in Settings > General ("Offer waiting mode").`);
      }
    };
    this.nudgeEl = h('div', { class: 'wait-nudge', role: 'status' },
      this.waitBtn.querySelector('svg').cloneNode(true),
      h('span', { class: 'wn-text', text: `Still working${this.turnStart ? ` (${formatDuration(now - this.turnStart)})` : ''}. Switch to waiting mode?` }),
      h('button', { class: 'btn primary wn-yes', text: 'Yes', onclick: () => answer(true) }),
      h('button', { class: 'btn wn-no', text: 'No', onclick: () => answer(false) }));
    this.el.querySelector('.composer').before(this.nudgeEl);
  }

  dropWaitNudge() {
    if (this.nudgeEl) this.nudgeEl.remove();
    this.nudgeEl = null;
  }

  setWaitingMode(on) {
    if (this.wmArmed === on) return;
    this.wmArmed = on;
    // Idle with open tasks counts as working too: the view shows at once instead of with the next turn.
    this.wmWorked = on && (this.status === 'running' || this.bgTasks.length > 0 || this.hasOpenTasks());
    // Armed by the user while idle with tasks open (after a restart, say, when no turn has ended yet): show the view now.
    if (on && this.status === 'idle' && this.hasOpenTasks()) this.lastTurnOk = true;
    this.applyWaitingMode();
    this.syncWaiting();
  }

  applyWaitingMode() {
    this.waitBtn.classList.toggle('on', this.wmArmed);
    this.waitBtn.title = this.wmArmed ? 'Waiting mode is on. Click to turn it off and show the chat.' : 'Waiting mode';
  }

  /**
   * Decides what the cell shows; runs on every state change (refreshState), never on a timer
   * except the single timeout below. The waiting view stands in for the chat while Claude works
   * (a turn, a background agent or shell). A question for the user shows the chat, which has its
   * context. Only the user's click turns waiting mode off. Idle is not finished: a background
   * task's notification often starts a new turn, so the view says Done only after the cell stays
   * idle, with nothing in the background, pending or scheduled, for WAIT_SETTLE_MS; new work takes
   * Done away again. A turn that failed or was stopped, an exit or a usage limit is not done: the
   * chat shows, which says what happened, and the view comes back with the next work.
   */
  syncWaiting() {
    if (this.closing) return;
    let view = false;
    let settling = false;
    if (this.wmArmed && this.pending.size === 0) {
      if (this.status === 'running' || this.bgTasks.length > 0) {
        this.wmWorked = true;
        view = true;
      } else if ((this.wmWorked || this.hasOpenTasks()) && this.lastTurnOk && this.status !== 'exited' && !this.limitHit && !this.limitResume) {
        view = true;
        settling = true;
      }
    }
    if (!settling) this.setWmDone(false);
    if (settling && (this.wmTimer || this.wmDone)) return; // still idle: a refresh with no new work (a focus, say) does not extend the wait
    clearTimeout(this.wmTimer);
    this.wmTimer = 0;
    if (settling) {
    // Idle with tasks still open: the work is probably not finished, so stay busy much longer before Done. Bounded, because a task Claude forgot to close would otherwise keep the cell busy forever.
      this.wmTimer = setTimeout(() => {
        this.wmTimer = 0;
        if (mcp.schedule.some(s => s.to === this.hqId)) this.syncWaiting(); // a message is due to wake it: start the timeout again and look later
        else this.setWmDone(true);
      }, this.hasOpenTasks() ? WAIT_OPEN_TASKS_MS : WAIT_SETTLE_MS);
    }
    this.setWmView(view);
  }

  setWmDone(done) {
    if (done === this.wmDone) return;
    this.wmDone = done;
    if (done) this.wmNews = false; // "still working in the background" no longer holds
    this.el.classList.toggle('wm-done', done);
    this.syncWaitingBusy();
    this.renderProgress();
  }

  setWmView(view) {
    if (view === this.wmView) return;
    if (view) {
      // Set once per opening, outside wv-body, so redrawing the progress never restarts the animation.
      this.loader = nextLoader(this.loader);
      const [name, desc, svg] = this.loader;
      this.waitEl.querySelector('.wv-loader').innerHTML = `<svg viewBox="0 0 40 40">${svg}</svg>`;
      this.waitEl.querySelector('.wv-hero').title = `${name}: ${desc}`;
      // a display:none scroller forgets where it was; a collapsed cell kept it in savedScroll
      [this.wmTop, this.wmStick] = this.collapsed && this.savedScroll ? this.savedScroll : [this.msgs.scrollTop, this.stickToBottom];
    }
    this.wmView = view;
    if (!view) {
      this.wmNews = false;
      // refreshState held the green border back while the view showed background work; it calls here, so set it directly.
      this.el.classList.toggle('unread', this.unread && this.pending.size === 0);
    }
    this.el.classList.toggle('wm-on', view);
    this.placeTray();
    if (!view && !this.collapsed) {
      if (this.live) this.scheduleLiveRender(); // text that streamed in while hidden was not drawn
      this.stickToBottom = this.wmStick;
      if (this.wmStick) this.pinToBottom();
      else this.msgs.scrollTop = this.wmTop;
    }
    this.renderProgress(); // the view and the panel share the data, not the element
  }

  /** The chat is not on screen: collapsed to the dock, or replaced by the waiting view. */
  get chatHidden() {
    return this.collapsed || this.wmView;
  }

  // ---------- images ----------

  async addImages(files) {
    for (const file of files) {
      if (!file.type.startsWith('image/')) {
        this.notice(`Only images can be attached (${file.name || file.type || 'file'} skipped).`, true);
        continue;
      }
      try {
        this.attachments.push(await prepareImage(file));
      } catch (err) {
        this.notice(`Could not attach ${file.name || 'image'}: ${err.message || err}`, true);
      }
    }
    this.renderAttachments();
    this.input.focus();
  }

  renderAttachments() {
    this.attachEl.replaceChildren(...this.attachments.map((a, i) => {
      const remove = h('button', { class: 'icon-btn remove', title: 'Remove image' }, icon('close'));
      remove.addEventListener('click', () => {
        this.attachments.splice(i, 1);
        this.renderAttachments();
      });
      return h('div', { class: 'attachment' }, h('img', { src: a.url, alt: 'attached image' }), remove);
    }));
  }

  // ---------- model and effort ----------

  /** Keeps a pick made in this cell as the default for the next new session of the same agent. */
  remember(choice) {
    if (this.backend === 'hermes') hermesRemember(choice);
    else if (this.backend === 'codex') codexRemember(choice);
    else if (this.backend === 'cloud') return; // each cloud cell picks its own model
    else rememberChoice(choice);
  }

  models() {
    return this.backend === 'hermes' ? hermesModels() : this.backend === 'codex' ? codexModels() : this.backend === 'cloud' ? cloudModels() : modelList();
  }

  modelLabel() {
    const list = this.models();
    if (this.modelChoice) {
      const m = list.find(x => x.value === this.modelChoice);
      return (m && m.displayName) || this.modelChoice;
    }
    // Default: name the model it resolves to, e.g. "Opus 5.5", even before this cell has started.
    const fallback = list.find(x => x.value === 'default');
    const target = this.resolvedModel || (fallback && fallback.resolvedModel);
    const resolved = target && list.find(x => x.value !== 'default' && x.resolvedModel === target);
    return resolved ? resolved.displayName : target || 'Default model';
  }

  /** Effort levels the chosen model accepts; empty when it has no effort setting. */
  effortLevels() {
    if (this.backend === 'hermes' || this.backend === 'cloud') return []; // neither has an effort setting
    if (this.backend === 'codex') return codexEffortLevels(this);
    // Searches the unfiltered list: a saved choice of a full model id still has its real effort levels.
    const m = (app.models.length ? app.models : FALLBACK_MODELS).find(x => x.value === (this.modelChoice || 'default'));
    if (!m || !app.models.length) return ALL_EFFORTS; // unknown yet: let Claude decide
    if (!m.supportsEffort) return [];
    return Array.isArray(m.supportedEffortLevels) && m.supportedEffortLevels.length ? m.supportedEffortLevels : ALL_EFFORTS;
  }

  updateModelLabel() {
    const effort = this.effortLevels().length ? this.effort || this.appliedEffort : null;
    this.modelBtn.querySelector('.label').textContent = effort ? `${this.modelLabel()} · ${effort}` : this.modelLabel();
    this.modelBtn.title = `Model: ${this.resolvedModel || this.modelChoice || 'default'}${effort ? `\nEffort: ${effort}` : ''}`;
    if (menuState.cell === this) refreshMenu();
  }

  async setModel(value) {
    const previous = this.modelChoice;
    this.modelChoice = value && value !== 'default' ? value : null;
    this.updateModelLabel();
    saveState();
    const dropCache = () => { if (this.modelChoice !== previous) this.dropCache(); }; // the prompt cache belongs to a model
    if (this.proc == null) return dropCache(); // applied with --model on the next spawn
    const reply = await this.control({ subtype: 'set_model', model: this.modelChoice || 'default' });
    if (reply && reply.subtype === 'error') {
      this.notice(`Could not switch model: ${reply.error || `rejected by ${this.agent}`}`, true);
      this.modelChoice = previous;
      this.updateModelLabel();
      saveState();
      return;
    }
    dropCache();
    await this.refreshApplied();
  }

  async setEffort(level) {
    const previous = this.effort;
    this.effort = level;
    this.updateModelLabel();
    saveState();
    if (this.proc == null) return; // applied with --effort on the next spawn
    const reply = await this.control({ subtype: 'apply_flag_settings', settings: { effortLevel: level } });
    if (reply && reply.subtype === 'error') {
      this.notice(`Could not change effort: ${reply.error || `rejected by ${this.agent}`}`, true);
      this.effort = previous;
      this.updateModelLabel();
      saveState();
      return;
    }
    await this.refreshApplied();
  }

  /** Reads the model and effort Claude is actually using. Only the `applied` summary is kept. */
  async refreshApplied() {
    const reply = await this.control({ subtype: 'get_settings' });
    const applied = reply && reply.subtype === 'success' && reply.response && reply.response.applied;
    if (!applied) return;
    if (typeof applied.model === 'string') this.resolvedModel = applied.model;
    if (typeof applied.effort === 'string') this.appliedEffort = applied.effort;
    this.updateModelLabel();
  }

  buildModelMenu(menuEl) {
    const current = this.modelChoice || 'default';
    const list = [...this.models()];
    if (!list.some(m => m.value === current)) list.push({ value: current, displayName: current });
    menuEl.append(h('div', { class: 'menu-title', text: 'Model' }));
    for (const m of list) {
      const checked = m.value === current;
      menuEl.append(h('button', { class: `menu-item${checked ? ' checked' : ''}`, onclick: () => this.setModel(m.value).then(() => this.remember({ model: this.modelChoice })) },
        icon(checked ? 'check' : 'blank'),
        h('span', { class: 'menu-main' }, h('span', { class: 'name', text: m.displayName || m.value }), m.description ? h('span', { class: 'desc', text: m.description }) : null)));
    }
    if (this.backend === 'hermes' || this.backend === 'cloud') return; // neither has an effort setting
    menuEl.append(h('div', { class: 'menu-title', text: 'Effort' }));
    const levels = this.effortLevels();
    if (!levels.length) {
      menuEl.append(h('div', { class: 'menu-note', text: 'This model has no effort setting.' }));
      return;
    }
    const active = this.effort || this.appliedEffort;
    menuEl.append(h('div', { class: 'segmented' }, levels.map(level =>
      h('button', { class: level === active ? 'on' : '', onclick: () => this.setEffort(level).then(() => this.remember({ effort: this.effort })) }, level))));
    if (!this.effort) menuEl.append(h('div', { class: 'menu-note', text: active ? `Using your default (${active}).` : 'Using your default effort.' }));
  }

  // ---------- API credits ----------

  /** Whether the session is on HQ's API key, or switched to it, so a turn may first need a restart. */
  apiSwitchDue() {
    return this.backend === 'claude' && (this.apiMode || this.procOnApi || this.onKeyAlways());
  }

  /** Whether the next claude this session starts runs on HQ's API key: switched to it, or marked for it. */
  onApiNext() {
    return this.backend === 'claude' && (this.apiMode || this.onKeyAlways());
  }

  /** The session was marked for HQ's API key before its first message, and a key is saved. */
  onKeyAlways() {
    return this.apiKeyed && this.backend === 'claude' && !!app.apiKeyHint;
  }

  /** The key button is offered on a Claude session that has not sent its first message yet. */
  keyChoiceOpen() {
    return this.backend === 'claude' && !this.sessionId && !this.promptWritten && !this.fork;
  }

  /** The key button: marks (or unmarks) this new session to run on HQ's API key from its first message. */
  toggleApiKeyed() {
    if (!this.keyChoiceOpen()) return;
    if (!this.apiKeyed && !app.apiKeyHint) {
      this.notice('Save a Claude Console API key in Settings > API key for API credits first.');
      openSettings();
      return;
    }
    this.apiKeyed = !this.apiKeyed;
    saveState();
    this.renderApi();
    const model = this.modelChoice ? '' : " With no model picked here, Claude uses the API's default model.";
    this.notice(this.apiKeyed
      ? `This session runs on your API key (${app.apiKeyHint}) from its first message, billed to the key's Console organization, not your plan.${model}`
      : 'This session runs on your plan.');
  }

  /** The session runs on HQ's API key only while the user chose it and the plan's usage is out. */
  apiWanted() {
    return this.apiMode && this.backend === 'claude' && !!app.apiKeyHint && planLimitedUntil() > Date.now();
  }

  /** Ends the switch once the plan's usage is back (or the key is gone), so the key never runs longer than needed. */
  settleApiMode() {
    if (!this.apiMode || this.apiWanted()) return;
    this.apiMode = false;
    for (const card of this.msgs.querySelectorAll('.limit-card[data-live]')) this.retireLimitCard(card); // that limit is over
    saveState();
    this.renderApi();
    if (this.onKeyAlways()) return; // it stays on the key, as it was marked for it
    this.notice(app.apiKeyHint ? "Your plan's usage is back, so this session is on your plan again." : 'The API key was removed from HQ, so this session is on your plan again.');
  }

  /**
   * Before HQ sends work: a claude started on the other credential is restarted, and the next start
   * resumes the session (--resume), so nothing is lost. Only between turns, since a stop ends the
   * prompts and background tasks of the process.
   */
  syncApi() {
    if (this.backend !== 'claude') return Promise.resolve();
    if (!this.apiSwitch) this.apiSwitch = this.switchCredential().finally(() => { this.apiSwitch = null; });
    return this.apiSwitch;
  }

  async switchCredential() {
    if (this.apiMode && !this.apiWanted() && !usage.data) await withTimeout(refreshUsage(), 15000); // just started: no figures yet
    this.settleApiMode();
    if (this.proc == null || this.procOnApi === this.onApiNext()) return;
    if (this.pending.size || this.bgTasks.length) {
      this.notice(`Claude still has work running, so this message stays on ${this.procOnApi ? 'your API key' : 'your plan'}.`);
      return;
    }
    if (!(await this.stopQuietly())) this.notice('Claude did not stop to change credentials, so this message uses the one it started with.', true);
  }

  /** The limit card's button: from the next message, this session runs on HQ's API key until the plan's usage is back. */
  async switchToApi() {
    if (this.apiMode || this.backend !== 'claude') return;
    if (!app.apiKeyHint) {
      openSettings();
      return;
    }
    if (!planLimitedUntil()) await refreshUsage();
    if (!planLimitedUntil()) {
      // Without usage figures the limit card is the only word on it, so the plan is tried again later.
      if (usage.error || !(usage.data && usage.data.available)) app.planLimitedUntil = Date.now() + API_RECHECK_MS;
      else {
        this.notice('Your plan has usage left, so this session stays on it.');
        return;
      }
    }
    this.apiMode = true;
    if (this.limitResume) this.setLimitResume(false); // it carries on now, on the key, rather than waiting for the plan
    saveState();
    this.renderApi();
    const size = this.ctx.tokens ? ` Its first request re-reads the conversation (about ${formatTokens(this.ctx.tokens)} tokens), as the plan's prompt cache does not carry over.` : '';
    const model = this.modelChoice ? '' : " With no model picked here, Claude uses the API's default model.";
    this.notice(`From your next message, this session runs on your API key (${app.apiKeyHint}) until your plan's usage is back (${resetText(planLimitedUntil()).replace(/^Resets/, 'resets')}).${size}${model} Nothing is sent until you send.`);
  }

  backToPlan() {
    if (!this.apiMode) return;
    this.apiMode = false;
    saveState();
    this.renderApi();
    this.notice('Back on your plan from the next message.');
  }

  /** Claude names the credential it runs on as each turn starts; a session meant for HQ's key that is not on it says so. */
  noteApiSource(source) {
    const was = this.apiSource;
    this.apiSource = source;
    if (was === source) return;
    if (this.procOnApi && source !== 'ANTHROPIC_API_KEY') {
      this.notice(`Claude is not using HQ's API key (it reports "${source}"), so this turn does not draw on your API credits. An env block in Claude's settings may set another credential.`, true);
    }
    this.renderApi();
  }

  /** The API chip: while the session is switched to HQ's key, or Claude reports running on an API key anyway. */
  renderApi() {
    const onHqKey = this.apiMode || this.procOnApi || this.onKeyAlways();
    // Before the first message the key button is the indicator; the chip takes over after it.
    const choosing = this.keyChoiceOpen();
    this.keyBtn.classList.toggle('hidden', !choosing);
    this.keyBtn.classList.toggle('on', choosing && this.onKeyAlways());
    this.keyBtn.title = !app.apiKeyHint ? 'Run this session on your API key (save one in Settings first)'
      : this.onKeyAlways() ? `This session runs on your API key (${app.apiKeyHint}) from its first message. Click for your plan.`
      : `Run this session on your API key (${app.apiKeyHint}) instead of your plan. Only before its first message.`;
    const show = this.backend === 'claude' && !choosing && (onHqKey || this.apiSource === 'ANTHROPIC_API_KEY');
    this.apiBtn.classList.toggle('hidden', !show);
    const spent = this.cost.apiUsd > 0 ? `\n${formatCost(this.cost.apiUsd)} spent on it in this HQ run, as Claude Code reports it` : '';
    this.apiBtn.title = !show ? '' : this.onKeyAlways()
      ? `On your API key (${app.apiKeyHint}): this session was marked for it before its first message${spent}`
      : onHqKey
      ? `On your API key${app.apiKeyHint ? ` (${app.apiKeyHint})` : ''}${this.apiMode ? " until your plan's usage is back" : ', back on your plan from the next message'}${spent}`
      : `Claude is using an ANTHROPIC_API_KEY from HQ's environment, not your plan${spent}`;
    const offer = this.backend === 'claude' && !onHqKey;
    for (const b of this.msgs.querySelectorAll('.limit-card[data-live] .limit-api')) {
      labelLimitApi(b);
      b.classList.toggle('hidden', !offer);
    }
    if (menuState.cell === this && menuState.anchor === this.apiBtn) refreshMenu();
  }

  buildApiMenu(menuEl) {
    const item = (name, ico, run) => h('button', { class: 'menu-item', onclick: () => { closeMenu(); run(); } }, icon(ico), h('span', { class: 'menu-main' }, h('span', { class: 'name', text: name })));
    menuEl.append(h('div', { class: 'menu-title', text: 'API credits' }), h('div', { class: 'menu-note', text: this.apiBtn.title }));
    if (this.apiMode) menuEl.append(item('Back to my plan now', 'arrow-left', () => this.backToPlan()));
    menuEl.append(h('div', { class: 'menu-note', text: "Max and Team plans' monthly API credits pay only for a key from the Console organization linked in claude.ai's billing settings. Any other key is billed as usual." }));
  }

  // ---------- MCP servers ----------

  async loadMcp() {
    this.mcpServers = null;
    this.mcpError = null;
    if (menuState.cell === this) refreshMenu();
    if (!(await this.ensureProcess())) {
      this.mcpError = 'Claude could not start.';
    } else {
      const reply = await this.control({ subtype: 'mcp_status' });
      if (!reply) this.mcpError = 'Claude stopped.';
      else if (reply.subtype === 'error') this.mcpError = reply.error || 'Claude could not list MCP servers.';
      else this.mcpServers = sanitizeMcp(reply.response && reply.response.mcpServers);
    }
    if (this.mcpServers) this.setMcpBadge(this.mcpServers);
    if (menuState.cell === this) refreshMenu();
  }

  async mcpAction(request, verb) {
    const reply = await this.control(request);
    if (reply && reply.subtype === 'error') {
      this.mcpError = `Could not ${verb} ${request.serverName}: ${reply.error || 'rejected by Claude'}`;
      if (menuState.cell === this) refreshMenu();
      return;
    }
    await this.loadMcp();
  }

  setMcpBadge(servers) {
    const bad = servers.filter(s => s.status === 'failed' || s.status === 'needs-auth');
    this.mcpBtn.classList.toggle('warn', bad.length > 0);
    this.mcpBtn.title = bad.length ? `MCP servers: ${bad.map(s => `${s.name} (${s.status})`).join(', ')}` : 'MCP servers';
  }

  buildMcpMenu(menuEl) {
    const refresh = h('button', { class: 'icon-btn', title: 'Refresh', onclick: () => this.loadMcp() }, icon('refresh'));
    menuEl.append(h('div', { class: 'menu-title row' }, h('span', { text: 'MCP servers' }), h('span', { class: 'spacer' }), refresh));
    if (this.mcpError) menuEl.append(h('div', { class: 'menu-note error', text: this.mcpError }));
    if (!this.mcpServers) {
      if (!this.mcpError) menuEl.append(h('div', { class: 'menu-note', text: this.proc == null ? 'Starting Claude…' : 'Loading…' }));
      return;
    }
    if (!this.mcpServers.length) {
      menuEl.append(h('div', { class: 'menu-note', text: 'No MCP servers are configured for this folder.' }));
      return;
    }
    for (const s of this.mcpServers) {
      const enabled = s.status !== 'disabled';
      const toggle = h('button', { class: `switch${enabled ? ' on' : ''}`, title: enabled ? 'Disable' : 'Enable', role: 'switch', 'aria-checked': String(enabled) });
      toggle.addEventListener('click', () => this.mcpAction({ subtype: 'mcp_toggle', serverName: s.name, enabled: !enabled }, enabled ? 'disable' : 'enable'));
      const reconnect = enabled ? h('button', { class: 'icon-btn', title: 'Reconnect' }, icon('debug-restart')) : null;
      if (reconnect) reconnect.addEventListener('click', () => this.mcpAction({ subtype: 'mcp_reconnect', serverName: s.name }, 'reconnect'));
      const detail = [s.status, s.source || s.scope, s.tools ? `${s.tools} tools` : ''].filter(Boolean).join(' · ');
      menuEl.append(h('div', { class: `mcp-row mcp-${s.status}` },
        h('span', { class: 'mcp-dot' }),
        h('span', { class: 'menu-main' }, h('span', { class: 'name', text: s.name, title: s.name }), h('span', { class: 'desc', text: detail }),
          s.error ? h('span', { class: 'desc error', text: s.error }) : null),
        reconnect, toggle));
    }
  }

  // ---------- state ----------

  setStatus(status) {
    if (status === 'running' && this.status !== 'running') this.startTurn();
    if (status === 'running') this.lastTurnOk = false;
    if (status !== this.status && !this.quiet) logActivity(this, status);
    this.status = status;
    this.refreshState();
    if (status !== 'running' && this.held.length) queueMicrotask(() => this.sendHeld());
  }

  // ---------- steer or queue ----------

  /** What a message sent mid-turn does here: the choice made in this chat, else what this agent always did. */
  busySendMode() {
    return this.busySend || (this.backend === 'hermes' ? 'queue' : 'steer');
  }

  /** Whether this chat offers the toggle: Claude and Hermes (Codex and cloud cells keep their own way). */
  busySendOffered() {
    return this.backend === 'claude' || this.backend === 'hermes';
  }

  setBusySend(mode) {
    this.busySend = mode;
    this.renderBusySend();
    saveState();
  }

  renderBusySend() {
    const chip = this.busyChip;
    chip.classList.toggle('hidden', !this.busySendOffered());
    const steer = this.busySendMode() === 'steer';
    chip.classList.toggle('steer', steer);
    chip.setAttribute('aria-pressed', String(steer));
    chip.querySelector('.label').textContent = steer ? 'Steer' : 'Queue';
    chip.querySelector('.codicon').className = `codicon codicon-${steer ? 'debug-step-into' : 'list-ordered'}`;
    chip.title = steer
      ? (this.backend === 'hermes'
        ? 'Steer: a message sent while Hermes works stops its turn and goes next. Click to queue instead.'
        : 'Steer: a message sent while Claude works reaches it at its next step, in the same turn. Click to queue instead.')
      : `Queue: a message sent while ${this.agent} works waits until the turn ends, then goes as the next prompt. Click to steer instead.`;
  }

  /** Whether HQ itself holds a message sent now (Claude queue, Hermes steer); the other two pass straight to the agent. */
  holdsMessage() {
    if (!this.busySendOffered() || this.status !== 'running' || this.proc == null) return false;
    const mode = this.busySendMode();
    return (this.backend === 'claude' && mode === 'queue') || (this.backend === 'hermes' && mode === 'steer');
  }

  /** Keeps a message sent mid-turn until the turn ends; for Hermes steer, stops the turn so that is now. */
  holdMessage(text, images) {
    this.input.value = '';
    autoGrow(this.input);
    slashClose(this);
    this.attachments = [];
    this.renderAttachments();
    saveState();
    const steer = this.busySendMode() === 'steer';
    const bubble = this.append(userBubble(text, images.map(i => i.url), Date.now()));
    bubble.classList.add('held');
    const entry = { text, images, bubble };
    const drop = h('button', { class: 'icon-btn held-drop', title: 'Take this message back into the composer' }, icon('close'));
    drop.addEventListener('click', () => {
      this.held = this.held.filter(e => e !== entry);
      bubble.remove();
      if (!this.input.value.trim()) { this.input.value = text; autoGrow(this.input); }
      this.attachments.push(...images);
      this.renderAttachments();
    });
    bubble.append(h('div', { class: 'held-note' }, h('span', { text: steer ? 'Steering: stopping the turn, then this goes next' : 'Queued: goes when this turn ends' }), drop));
    this.held.push(entry);
    this.stickToBottom = true;
    if (steer && !this.steering) {
      this.steering = true;
      this.interrupt();
    }
  }

  /** The turn ended: what was held goes now, as one prompt, so the agent reads it all in one turn. */
  async sendHeld() {
    this.steering = false;
    if (!this.held.length || this.status === 'running' || this.closing) return;
    const held = this.held;
    this.held = [];
    for (const e of held) e.bubble.remove();
    const text = held.map(e => e.text).filter(Boolean).join('\n\n');
    const images = held.flatMap(e => e.images);
    await this.submit(null, '', { text, images });
  }

  refreshState() {
    const waiting = this.pending.size > 0;
    const el = this.el;
    el.classList.toggle('state-running', this.status === 'running' && !waiting);
    el.classList.toggle('state-waiting', waiting);
    el.classList.toggle('state-exited', this.status === 'exited');
    el.classList.toggle('state-bg', this.bgTasks.length > 0 && this.status !== 'running' && !waiting);
    // A reply while waiting mode still shows background work is most likely a progress note: the waiting view badges it instead.
    el.classList.toggle('unread', this.unread && !waiting && !(this.wmView && this.bgTasks.length));
    this.stopBtn.classList.toggle('hidden', this.status !== 'running' && !waiting);
    this.stateEl.textContent = stateOf(this)[1]; // shown while collapsed, where the chat cannot say it
    const parent = this.parentCell();
    if (parent) parent.renderLineage(); // its count lights up while this one waits on the user
    // Answered from its starter's tray: the focus goes back to the starter, whose chat is on screen.
    if (parent && app.focused === this && this.collapsed && !waiting && this.trayRowEl && this.trayRowEl.isConnected) focusCell(parent, false);
    this.syncWaiting();
    this.syncWaitingBusy();
    this.renderProgress();
    this.renderContext(); // the button waits while a turn runs
    if (app.deputy) deputyViewSync(); // a prompt here may come and go from the deputy's view, and its own card shows its chat
    updateSummary();
  }

  /** Anything that would be lost if this cell's claude stopped now. */
  busy() {
    return this.status === 'running' || this.pending.size > 0 || this.bgTasks.length > 0;
  }

  setBackground(tasks) {
    this.bgTasks = tasks;
    if (!tasks.length) this.wmNews = false; // "still working in the background" is no longer true
    this.pruneTaskProgress();
    this.refreshState();
  }

  /** Keeps a backgrounded tool call marked as running until its task reports back. */
  onTaskEvent(m) {
    const t = m.tool_use_id && this.tools.get(m.tool_use_id);
    if (m.subtype === 'task_started') {
      if (t && m.is_backgrounded) t.item.classList.add('bg');
      return;
    }
    // task_notification: the task is done, even if a background_tasks_changed was missed.
    if (t) {
      t.item.classList.remove('bg');
      if (m.status === 'failed') t.item.classList.replace('ok', 'err');
    }
    this.taskProgress.delete(String(m.task_id));
    if (this.bgTasks.some(x => x.id === m.task_id)) this.setBackground(this.bgTasks.filter(x => x.id !== m.task_id));
    else this.renderProgress();
  }

  markUnread() {
    if (this.quiet) return;
    const doc = this.el.ownerDocument; // a pop-out's own window, or HQ's
    const seen = doc.hasFocus() && app.focused === this && !this.collapsed && !doc.hidden;
    if (!seen) {
      this.unread = true;
      invoke('request_attention').catch(() => {});
    }
  }

  // ---------- process ----------

  async ensureProcess() {
    if (this.proc != null) return true;
    if (this.spawning) return this.spawning;
    this.spawning = (async () => {
      if (this.backend === 'claude') updateClaude(); // runs in the background; a spawn does not wait for it
      if (this.backend === 'codex') await codexBeforeSpawn(this);
      this.spawnedFresh = !this.sessionId; // Remote Control waits for a new session's first prompt
      this.settleApiMode();
      const onApi = this.onApiNext();
      try {
        for (let attempt = 0; ; attempt++) {
          try {
            this.proc = await this.spawnProcess(onApi);
            this.procHosted = await invoke('session_hosted', { id: this.proc }).catch(() => false);
            // The plan's prompt cache does not carry over to the key, or back. A replayed cache's credential is unknown.
            if (this.cache && this.cache.onApi != null && this.cache.onApi !== onApi) this.dropCache();
            this.procOnApi = onApi;
            break;
          } catch (err) {
            // The spawn can fail while `claude update` replaces the binary: wait for it, then try once more.
            if (attempt === 0 && this.backend === 'claude' && claudeUpdate.promise) {
              this.metaEl.textContent = 'Updating Claude Code…';
              await withTimeout(claudeUpdate.promise, CLAUDE_UPDATE_WAIT_MS);
              if (this.metaEl.textContent === 'Updating Claude Code…') this.metaEl.textContent = '';
              continue;
            }
            this.notice(String(err), true);
            this.setStatus('exited');
            if (this.backend === 'claude') checkClaudeSetup({ force: true });
            return false;
          }
        }
      } finally {
        this.spawning = null;
      }
      if (this.closing) { // cell was closed while claude was starting
        invoke('kill_session', { id: this.proc });
        this.proc = null;
        return false;
      }
      this.cost.procUsd = 0;
      this.cost.procTokens = 0;
      this.remoteAsked = false;
      this.renderApi();
      this.initialize();
      return true;
    })();
    return this.spawning;
  }

  spawnProcess(apiKey) {
    const channel = new Channel();
    channel.onmessage = batch => this.onLine(batch);
    return invoke('spawn_session', {
      cwd: this.cwd,
      resume: this.sessionId,
      permissionMode: this.permissionMode,
      model: this.modelChoice,
      effort: this.effortLevels().length ? this.effort : null,
      fork: this.fork,
      backend: this.backend,
      autoTasks: app.settings.autoTasks !== false,
      maxAgents: app.settings.maxAgents, // 0 is no limit
      apiKey,
      mcp: app.settings.mcp !== false,
      cellKey: this.hqId,
      onEvent: channel,
    });
  }

  /**
   * Connects to the session a session host kept running while HQ restarted (or the page reloaded):
   * draws the transcript up to when it started, then the host replays everything since, then it goes on live.
   * Falls back to the update's resume when the host cannot be reached.
   */
  async reattach() {
    const hosted = this.hosted;
    this.hosted = null;
    this.historyPending = false;
    const marked = this.resumeAfterUpdate;
    this.resumeAfterUpdate = false; // carries on by itself; no resume prompt
    this.historyUntil = hosted.fromMs || null; // the host replays the open turn from here; the transcript draws what came before
    this.reattaching = true;
    // Set now: with no proc, a send while the history loads would start a second agent on the session.
    this.proc = hosted.id;
    this.procHosted = true;
    this.procOnApi = this.onApiNext();
    let done;
    this.reattachDone = new Promise(resolve => { done = resolve; });
    try {
      await this.reattachInner(hosted, marked);
    } finally {
      this.reattachDone = null;
      done();
    }
  }

  async reattachInner(hosted, marked) {
    await this.loadHistory(); // up to historyUntil, which stays: "Load earlier" must leave out the same lines
    if (this.closing) {
      invoke('kill_session', { id: hosted.id }).catch(() => {});
      this.reattaching = false;
      return;
    }
    const channel = new Channel();
    channel.onmessage = batch => this.onLine(batch);
    const replayed = new Promise(resolve => { this.replayDrawn = resolve; });
    try {
      await invoke('attach_session', { id: hosted.id, fromMs: hosted.fromMs || 0, onEvent: channel });
    } catch (err) {
      console.warn('reattach failed', err);
      // It ended while HQ was away, or the user stopped or cleared it while the history loaded: that
      // is its exit (which force-stop and /clear wait on), and the transcript has the rest.
      if (/no such session|not running/.test(String(err))) {
        const told = this.forced || this.quietExit;
        invoke('kill_session', { id: hosted.id }).catch(() => {});
        this.onExit({ type: 'hq_exit', code: 0, stderr: [] });
        if (!told) await this.redrawWhole(); // a stop or a clear keeps the view as it is
        else this.historyUntil = null;
        this.reattaching = false;
        if (!told) this.notice(`Session restored. ${this.agent} resumes when you send a message.`);
        return;
      }
      this.proc = null;
      this.procHosted = false;
      invoke('kill_session', { id: hosted.id }).catch(() => {});
      await this.redrawWhole(); // the view stops where the run began; the transcript has the rest
      this.reattaching = false;
      if (marked) { this.resumeAfterUpdate = true; this.resumeAfterRestart(); }
      else this.notice(`Could not reconnect to the running session (${err}). ${this.agent} resumes when you send a message.`, true);
      return;
    }
    // The replay comes down the channel after the call returns; sends wait until it is drawn.
    await withTimeout(replayed, 15000);
    this.replayDrawn = null;
    this.reattaching = false;
  }

  /** Draws the transcript again in full, for a reattach that did not get the replay meant to follow the cut-off history. */
  async redrawWhole() {
    this.historyUntil = null;
    if (!this.sessionId || this.closing) return;
    for (const m of [this.tools, this.tasks, this.taskCreates, this.taskProgress, this.openTools]) m.clear();
    this.msgs.replaceChildren();
    this.historyStart = 0;
    await this.loadHistory();
  }

  /** The host's record of a reattached session: what went in and out of it since it started, oldest first. */
  applyReplay(m) {
    this.replayQueue = [];
    this.drawReplay(m).finally(() => {
      const queued = this.replayQueue || [];
      this.replayQueue = null;
      for (const batch of queued) this.onLine(batch);
    });
  }

  /** Draws the replay through the live handlers, in slices that give the event loop back (a long turn is thousands of lines). */
  async drawReplay(m) {
    const entries = Array.isArray(m.entries) ? m.entries : [];
    if (m.truncated) this.notice('The start of this run is not shown: it was too long to keep.');
    const seen = Number(m.seen) || 0;
    let sliceStart = performance.now();
    let open = false; // whether the replay ends inside a turn
    for (const e of entries) {
      const line = e && e.line;
      if (!line || typeof line !== 'object') continue;
      this.quiet = !(Number(e.seq) > seen); // what the old window never saw (a turn that ended while HQ was away) is news
      this.stateOnly = !!e.state;
      try {
        if (e.in) this.replayInbound(line);
        else this.handle(line, false);
      } catch (err) {
        console.error('replay failed', err, line);
      }
      this.stateOnly = false;
      if (line.type === 'result') open = false;
      else if (!e.state && (line.type === 'assistant' || line.type === 'stream_event' || (e.in && line.type === 'user'))) open = true;
      if (this.closing) break;
      if (performance.now() - sliceStart > 12) {
        this.quiet = false;
        await new Promise(resolve => setTimeout(resolve, 0));
        sliceStart = performance.now();
      }
    }
    this.quiet = false;
    this.stateOnly = false;
    if (!open && this.status === 'running') this.setStatus('idle'); // no turn in flight: nothing to wait for
    if (this.replayDrawn) this.replayDrawn();
    if (this.proc == null) return; // it ended while HQ was away; onExit said so
    // Prompts still waiting are news again: the old window's notifications went with it.
    for (const [id, card] of this.pending) if (card.replayed) { card.replayed = false; this.armPrompt(id, card.afkReq || {}, card); }
    this.syncTitle();
    this.notice(`Reconnected: ${this.agent} kept working while HQ restarted.`);
    this.refreshApplied();
  }

  /** A line HQ had sent the session: a prompt is drawn, and an answer clears the prompt card it answered. */
  replayInbound(line) {
    if (line.type === 'user') {
      this.handle(line, true);
      this.setStatus('running');
    } else if (line.type === 'control_response') {
      const id = line.response && line.response.request_id;
      if (id && this.pending.has(id)) this.dropPrompt(id);
    }
  }

  async initialize() {
    const reply = await this.control({ subtype: 'initialize' });
    const r = reply && reply.subtype === 'success' && reply.response;
    if (this.backend !== 'claude') { // keeps its own lists, and has no Remote Control
      if (r && this.backend === 'hermes') hermesInitialized(r);
      if (r && this.backend === 'codex') codexInitialized(r);
      await this.refreshApplied();
      return;
    }
    // An API key's account has its own models and no Remote Control; HQ's lists follow the plan.
    if (r && !this.procOnApi) {
      if (Array.isArray(r.models) && r.models.length) {
        app.models = sanitizeModels(r.models);
        saveState();
      }
      if (Array.isArray(r.commands)) app.commands = sanitizeCommands(r.commands);
      if (typeof r.remote_control_available === 'boolean') app.remoteAvailable = r.remote_control_available;
      if (app.remoteDefault == null && typeof r.remote_control_auto_enable === 'boolean') {
        app.remoteDefault = r.remote_control_auto_enable; // seeded once from the account, then the user's choice
        saveState();
      }
    }
    if (this.remote == null) {
      this.remote = !!app.remoteDefault;
      saveState();
    }
    renderRemoteButtons();
    // A session that already has a transcript has its title and messages, so Remote Control can start now.
    if (this.remote && (!this.spawnedFresh || this.promptWritten)) this.autoEnableRemote();
    await this.refreshApplied();
  }

  write(obj) {
    if (this.proc == null) return Promise.resolve();
    if (this.quiet) return Promise.resolve(false); // replaying: the old window already sent what was needed
    return invoke('send_line', { id: this.proc, line: JSON.stringify(obj) }).then(() => true, err => { this.notice(String(err), true); return false; }); // resolves to whether it was sent
  }

  /** Sends a control request; resolves with Claude's control_response (or null if the process ends). */
  control(request) {
    const requestId = nextRequestId();
    const reply = new Promise(resolve => this.controls.set(requestId, resolve));
    this.write({ type: 'control_request', request_id: requestId, request }).then(sent => {
      // Not sent (no process, or a replay): nothing will answer it.
      if (sent !== true && this.controls.has(requestId)) { this.controls.get(requestId)(null); this.controls.delete(requestId); }
    });
    return reply;
  }

  respond(requestId, response) {
    return this.write({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
  }

  /**
   * Sends the composer's text and images, or `prompt` instead (HQ's own), which leaves the composer
   * alone. `restore`: what of HQ's prompt goes back in the composer if it is never sent (the user's own words).
   */
  async submit(prompt = null, restore = '', typed = null) {
    if (this.missing || this.clearing) return;
    if (this.historyLoading) await this.historyLoading; // the transcript is drawn first, so live messages follow it
    if (this.reattachDone) await this.reattachDone; // and a reconnecting session's replay too
    // typed: what the user wrote earlier and HQ held (sendHeld), sent as if typed now, leaving the composer alone.
    const text = prompt ?? (typed ? typed.text : this.input.value.trim());
    const images = prompt == null ? (typed ? typed.images : this.attachments) : [];
    if (!text && !images.length) return;
    if (prompt == null && !typed && this.holdsMessage()) {
      this.holdMessage(text, images);
      return;
    }
    if (this.limitResume) this.setLimitResume(false); // sent now, by the user or by checkLimitResumes
    // /clear (and its aliases) is answered here: Claude's own /clear would change the session
    // behind HQ's back. The cell starts a new session; the old one stays on disk for Resume.
    const clear = prompt == null && !images.length && /^\/(?:clear|reset|new)(?:\s+([\s\S]*))?$/.exec(text);
    if (clear) {
      if (this.status === 'running' || this.pending.size || this.spawning) {
        this.notice(`${this.agent} is still working. Stop it (Esc) before you clear the conversation.`, true);
        return;
      }
      this.input.value = '';
      autoGrow(this.input);
      slashClose(this);
      await this.clearConversation(clear[1] || '');
      return;
    }
    for (const old of this.msgs.querySelectorAll('.item.user.unsent')) old.remove(); // a prompt that failed to send is replaced by this one
    const draft = { text, images, cancelled: false, bubble: null, addedPrompt: false, titled: false, hq: prompt != null, restore };
    if (prompt == null && !typed) {
      this.input.value = '';
      autoGrow(this.input);
      slashClose(this);
      saveState(); // the sent text is no longer a draft
      this.attachments = [];
      this.renderAttachments();
    }
    this.stickToBottom = true;
    // HQ's own prompt shows as a notice instead, and names nothing; one an agent sent through HQ's tools shows as what it said.
    if (prompt == null) draft.bubble = this.append(userBubble(text, images.map(i => i.url), Date.now()));
    else if (isMcpMessage(text)) this.append(mcpBubble(text, Date.now()));
    if (prompt == null && !this.aiTitle && !this.customTitle && text && this.promptText.length < 2000) {
      this.promptText = `${this.promptText}\n${text}`.trim().slice(0, 2000);
      draft.addedPrompt = true;
    }
    if (!this.title && prompt == null) {
      this.setTitle(firstLine(text, 90) || 'Image');
      draft.titled = true;
      saveState();
    }
    if (prompt == null) {
      this.unread = false;
      afkUserSent(this);
    }
    const idle = this.status !== 'running'; // between turns: syncApi checks the rest
    if (this.status !== 'running') this.queuedTexts = []; // a new turn: the agent has read everything sent before it
    else if (prompt == null) this.queuedTexts.push({ text, images: images.length, results: 0 });
    this.setStatus('running');
    this.drafts.add(draft);
    // A message sent during a restart onto the other credential waits for it rather than writing to the dying process.
    if (this.apiSwitch || (idle && this.apiSwitchDue())) {
      await this.syncApi();
      if (draft.cancelled || this.closing) {
        this.drafts.delete(draft);
        return;
      }
      if (this.status !== 'running') this.setStatus('running'); // the restart's exit set the cell idle
    }
    const started = await this.ensureProcess();
    this.drafts.delete(draft);
    if (draft.cancelled || this.closing) return;
    if (!started) {
      this.unsend(draft, true);
      return;
    }
    // Not on a slash command: Claude Code only runs one sent as the whole prompt.
    const slash = /^\/[\w:-]+(\s|$)/.test(text.trimStart());
    // Blocks even for plain text: Claude then records no prompt text in the transcript's first enqueue,
    // which is how the resume list tells HQ's sessions from an agent's `claude -p` (store.rs is_agent).
    const hint = this.backend === 'hermes' ? hermesOneSentence(this, text, slash) : null;
    const content = images.length || (text && !slash)
      ? [...images.map(i => ({ type: 'image', source: { type: 'base64', media_type: i.mediaType, data: i.data } })), ...(text ? [{ type: 'text', text }] : []),
        ...(hint ? [{ type: 'text', text: hint }] : [])]
      : text;
    if (text) this.sentPrompts.push(text);
    if (!this.promptWritten) {
      this.promptWritten = true;
      this.renderApi(); // the key choice is made: the chip shows it from here on
    }
    const written = this.write({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null });
    // After the first prompt is written, so that Claude has a message to title the remote session from.
    if (this.remote && this.spawnedFresh) this.autoEnableRemote();
    if (prompt == null && text && text !== this.launchPrompt) this.lastUserText = text; // HQ's own prompts are not the user's words, nor is a command line's
    this.lastSent = draft; // until Claude answers, so that a process that dies at startup gives the prompt back
  }

  /** Picks up the work an update cut off: the transcript is drawn (even in a collapsed cell), then the agent is told to carry on. */
  async resumeAfterRestart() {
    if (this.closing || this.missing || !app.cells.includes(this)) return;
    if (this.historyPending) {
      this.historyPending = false;
      this.loadHistory();
    }
    if (this.historyLoading) await this.historyLoading; // drawn without the usual "resumes when you send" notices
    this.resumeAfterUpdate = false;
    const texts = this.resumeQueued;
    this.resumeQueued = [];
    // The user may have taken the cell over in the meantime (stagger and history load), or closed it.
    if (this.closing || this.clearing || this.proc != null || this.status === 'running' || !app.cells.includes(this)) {
      if (texts.length && !this.closing && this.proc == null) { // unread messages from before the update go back in the composer
        this.input.value = [...texts, this.input.value].filter(Boolean).join('\n\n');
        autoGrow(this.input);
        saveState();
      }
      return;
    }
    this.notice(RESUME_NOTICE);
    const queued = texts.map(t => `\n\n---\n${t}`).join('');
    this.submit(queued ? `${RESUME_PROMPT}\n\nMessages I sent during that turn, which you may not have read yet:${queued}` : RESUME_PROMPT, texts.join('\n\n'));
  }

  /**
   * Puts a prompt that was never sent back in the composer, and undoes the title and title text it
   * set, so a prompt Claude never saw cannot become the session's name. `keepBubble` marks the
   * bubble as not sent (a failed start); otherwise it is removed (the user pressed Esc).
   */
  unsend(draft, keepBubble) {
    if (draft.hq) {
      if (draft.restore) {
        this.input.value = this.input.value ? `${draft.restore}\n${this.input.value}` : draft.restore;
        autoGrow(this.input);
        saveState();
      }
      this.notice('This session could not carry on by itself. Send a message to continue it.', true);
      return;
    }
    const current = this.input.value;
    this.input.value = draft.text && current ? `${draft.text}\n${current}` : draft.text || current;
    autoGrow(this.input);
    this.attachments = [...draft.images, ...this.attachments];
    this.renderAttachments();
    if (draft.addedPrompt && this.promptText.endsWith(draft.text)) this.promptText = this.promptText.slice(0, this.promptText.length - draft.text.length).trim();
    if (draft.titled && !this.aiTitle && !this.customTitle) {
      this.setTitle('');
      saveState();
    }
    const inner = draft.bubble && draft.bubble.querySelector('.bubble');
    if (keepBubble && inner) {
      draft.bubble.classList.add('unsent');
      inner.append(h('div', { class: 'unsent-tag', text: 'Not sent' }));
    } else if (draft.bubble) {
      draft.bubble.remove();
    }
    saveState();
  }

  interrupt() {
    if (this.drafts.size && this.proc == null) {
      // Claude is still starting, so nothing was sent yet: take the prompts back.
      for (const draft of [...this.drafts].reverse()) { // last first, so each is put in front of the text already restored
        draft.cancelled = true;
        this.unsend(draft, false);
      }
      this.drafts.clear();
      this.setStatus('idle');
      return;
    }
    if (this.proc == null) return;
    this.control({ subtype: 'interrupt' }).then(reply => {
      // Hermes refuses to stop a turn it started itself, and Force stop would not end it either.
      if (this.backend !== 'hermes' || !reply || reply.subtype !== 'error') return;
      this.clearForceNote();
      this.notice(reply.error, true);
    });
    if (!this.interruptTimer) this.interruptTimer = setTimeout(() => this.offerForceStop(), FORCE_STOP_AFTER_MS);
  }

  /** The CLI normally answers an interrupt at once; when it does not, the user may end the process. */
  offerForceStop() {
    this.interruptTimer = null;
    if (this.proc == null || (this.status !== 'running' && !this.pending.size)) return;
    const note = this.notice(`${this.agent} has not stopped yet.`);
    note.append(' ', h('button', { class: 'btn', text: 'Force stop', onclick: () => { this.clearForceNote(); this.forceStop(); } }));
    this.forceNote = note;
  }

  clearForceNote() {
    clearTimeout(this.interruptTimer);
    this.interruptTimer = null;
    if (this.forceNote) this.forceNote.remove();
    this.forceNote = null;
  }

  /** Ends the process. The session resumes (--resume) in a new one when the next message is sent. */
  forceStop() {
    if (this.proc == null) return;
    this.forced = true;
    invoke('kill_session', { id: this.proc });
  }

  /** Ends the process and starts the cell over as a new session in the same folder. `name` titles it. */
  async clearConversation(name) {
    this.oneSentence = false; // a new conversation starts at normal length
    this.clearing = true;
    try {
      await this.resetSession(name);
    } finally {
      this.clearing = false;
    }
  }

  /** Whether Revive can open this cell's Hermes session again. */
  canRevive() {
    return this.backend === 'hermes' && !!this.sessionId && !this.fork && !this.missing && !this.closing;
  }

  /**
   * Hermes only: ends this cell's process and opens the same session in a new one, which reattaches to a turn the
   * gateway is still running. Nothing is sent, so no work is done twice. Resolves to whether a process is running.
   */
  async revive() {
    if (!this.canRevive() || this.reviving) return false;
    this.reviving = true;
    try {
      if (!(await this.stopQuietly())) {
        this.notice(`Could not revive: ${this.agent} did not stop. Try again.`, true);
        return false;
      }
      this.notice('Reviving this Hermes session. Nothing is sent again.');
      return await this.ensureProcess();
    } finally {
      this.reviving = false;
    }
  }

  /** Puts a Revive button on a Hermes error note. */
  offerRevive(note) {
    if (!note || !this.canRevive()) return;
    note.append(' ', h('button', { class: 'btn', text: 'Revive', onclick: () => this.revive() }));
  }

  /** Ends the process without a word in the chat; resolves to whether it ended. */
  async stopQuietly() {
    if (this.proc == null) return true;
    this.quietExit = true;
    const exited = new Promise(resolve => { this.exitWaiter = resolve; });
    invoke('kill_session', { id: this.proc });
    await withTimeout(exited, 5000);
    this.exitWaiter = null;
    return this.proc == null; // when not, quietExit stays set so its late exit says nothing
  }

  async resetSession(name) {
    this.epoch = (this.epoch || 0) + 1; // a handoff still being written belongs to the old session
    if (!(await this.stopQuietly())) {
      this.notice(`Could not clear: ${this.agent} did not stop. Try again.`, true);
      return;
    }
    for (const id of [...this.pending.keys()]) this.dropPrompt(id);
    Object.assign(this, {
      sessionId: null, fork: false, bridgeSessionId: null, aiTitle: false, renamePending: false, titleTries: 0,
      titleAsked: '', promptText: '', sentPrompts: [], lastUserText: '', lastReply: '', lastSaid: null, lastSaidOpen: false, wmNews: false, wmWorked: false, lastTurnOk: false, replyLog: [], mcpExpect: false, turnTexts: [], tasksStale: false, lastDuration: '',
      historyStart: 0, historyUntil: null, historyPending: false, statusAnswer: null, live: null, promptWritten: false, lastSent: null,
      remoteAsked: false, currentTool: null, turnStart: null, turnTools: 0, resumeWarning: null,
    });
    const title = name.replace(/\s+/g, ' ').trim();
    this.customTitle = title || null;
    this.renamePending = !!title; // saved in the new transcript once Claude has written it
    this.ctx = { tokens: null, window: null, info: null, infoAt: 0, loading: null, model: null };
    this.cache = null;
    this.renderCache();
    this.renderApi(); // a new session: its key button is back until its first message
    for (const m of [this.tools, this.tasks, this.taskCreates, this.taskProgress, this.openTools, this.stoppingTasks]) m.clear();
    this.msgs.replaceChildren();
    this.stickToBottom = true;
    this.setTitle('');
    this.setStatus('idle');
    this.renderContext();
    this.renderProgress();
    saveState();
    this.notice('Conversation cleared. The previous session stays on disk: Resume can open it again.');
  }

  /** Puts the running agent back in SESSION_MODE (after plan mode, or a session that reports another). */
  async restoreMode() {
    const mode = SESSION_MODE[this.backend];
    this.permissionMode = mode;
    this.renderMode();
    if (this.proc == null) return; // the backend starts every session in it
    const reply = await this.control({ subtype: 'set_permission_mode', mode });
    if (reply && reply.subtype === 'error') this.notice(`Could not switch to ${mode} mode: ${reply.error || `rejected by ${this.agent}`}`, true);
  }

  /** The mode is never chosen in HQ (SESSION_MODE); the cell only records it for its styling. */
  renderMode() {
    this.el.dataset.mode = this.permissionMode;
  }

  requestClose(btn) {
    if (this.busy() && !btn.classList.contains('confirm')) {
      btn.classList.add('confirm');
      btn.title = this.status === 'running' || this.pending.size ? `${this.agent} is working. Click again to close.` : 'Background tasks are still running. Click again to stop them and close.';
      btn.style.color = 'var(--error)';
      setTimeout(() => { btn.classList.remove('confirm'); btn.style.color = ''; btn.title = 'Close session'; }, 3000);
      return;
    }
    closeCell(this);
  }

  dispose() {
    if (!this.closing) logActivity(this, 'closed');
    this.closing = true;
    if (menuState.cell === this) closeMenu();
    if (this.proc != null) invoke('kill_session', { id: this.proc });
    this.proc = null;
    const view = viewOf(this);
    for (const k of ['renderTimer', 'scrollFrame', 'progressFrame']) view.cancelAnimationFrame(this[k]);
    clearTimeout(this.interruptTimer);
    clearTimeout(this.wmTimer);
  }

  // ---------- protocol ----------

  /** The backend sends batches: a JSON array of messages, with `hq_exit` last. A lone object or string is accepted too. */
  onLine(batch) {
    if (this.closing) return;
    let list = batch;
    if (typeof batch === 'string') {
      try { list = [JSON.parse(batch)]; } catch { return; }
    } else if (!Array.isArray(batch)) {
      list = [batch];
    }
    if (this.replayQueue) { this.replayQueue.push(list); return; } // a replay is drawing: these follow it
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      if (this.closing) return;
      if (!m || typeof m !== 'object') continue;
      try {
        this.handle(m, false);
      } catch (err) {
        console.error('render failed', err, m);
      }
      // The replay just started drawing in slices: the rest of this batch waits behind it.
      if (this.replayQueue && i + 1 < list.length) { this.replayQueue.push(list.slice(i + 1)); return; }
    }
  }

  handle(m, replay) {
    if (m.timestamp) { const t = Date.parse(m.timestamp); if (Number.isFinite(t)) this.msgTs = t; }
    if (this.lastSent && !replay && (m.type === 'stream_event' || m.type === 'assistant' || m.type === 'result' || (m.type === 'system' && m.subtype === 'init'))) this.lastSent = null;
    switch (m.type) {
      case 'system': return this.onSystem(m);
      case 'stream_event': return this.onStreamEvent(m);
      case 'assistant': return this.onAssistant(m, replay);
      case 'user': return this.onUser(m, replay);
      case 'result': return this.onResult(m);
      case 'control_request': return this.onControlRequest(m);
      case 'control_cancel_request': return this.dropPrompt(m.request_id);
      case 'control_response': return this.onControlResponse(m);
      case 'hq_exit': return this.onExit(m);
      case 'hq_replay': return this.applyReplay(m);
      case 'rate_limit_event':
        if (this.backend !== 'claude' || this.procOnApi) return; // an API key's limits say nothing about the plan
        this.onRateLimit(m.rate_limit_info);
        return scheduleUsageRefresh(this);
      case 'custom-title':
      case 'ai-title': return this.onTitleLine(m);
      default: return; // keep_alive, future types
    }
  }

  onSystem(m) {
    if (m.subtype === 'init') {
      const changed = this.sessionId !== m.session_id;
      this.sessionId = m.session_id || this.sessionId;
      if (changed) this.fork = false; // the fork now has its own ID
      if (m.model) { this.resolvedModel = m.model; this.updateModelLabel(); }
      if (this.backend === 'claude' && typeof m.apiKeySource === 'string') this.noteApiSource(m.apiKeySource);
      if (Array.isArray(m.mcp_servers)) this.setMcpBadge(sanitizeMcp(m.mcp_servers));
      // Any mode but SESSION_MODE is put back, once per process; plan mode (Claude entered it itself)
      // stays until its plan is approved (planCard).
      if (m.permissionMode === 'plan' || m.permissionMode === SESSION_MODE[this.backend]) {
        this.permissionMode = m.permissionMode;
        this.renderMode();
      } else if (m.permissionMode && this.modeFixedFor !== this.proc) {
        this.modeFixedFor = this.proc;
        this.restoreMode();
      }
      if (changed) saveState();
      if (this.status !== 'running' && !this.stateOnly) this.setStatus('running'); // a replayed state line says how things stand, not that a turn began
      // A pending rename waits for the turn's end, when Claude's transcript surely exists.
      if (!this.renamePending) this.syncTitle();
    } else if (m.subtype === 'status') {
      this.onStatus(m);
    } else if (m.subtype === 'compact_boundary') {
      this.onCompactBoundary(m);
    } else if (m.subtype === 'bridge_state') {
      this.onBridgeState(m);
    } else if (m.subtype === 'worker_shutting_down') {
      this.setRemoteState('off');
    } else if (m.subtype === 'background_tasks_changed') {
      this.setBackground(sanitizeTasks(m.tasks)); // Claude's full list, sent whenever it changes
    } else if (m.subtype === 'task_started' || m.subtype === 'task_notification') {
      this.onTaskEvent(m);
    } else if (m.subtype === 'task_progress') {
      this.onTaskProgress(m);
    }
  }

  onStreamEvent(m) {
    if (m.parent_tool_use_id) return; // subagent chatter is shown when its messages complete
    const ev = m.event || {};
    if (this.status !== 'running') this.setStatus('running');
    if (ev.type === 'message_start') {
      this.live = { msgId: ev.message && ev.message.id, blocks: new Map() };
      // The request's size is known as soon as it starts, long before its first block completes.
      if (ev.message) this.noteUsage({ message: ev.message });
    } else if (ev.type === 'content_block_start' && this.live) {
      const type = ev.content_block && ev.content_block.type;
      if (type === 'text') {
        const md = h('div', { class: 'md streaming' });
        const item = this.append(h('div', { class: 'item text' }, md));
        this.turnTexts.push(item);
        this.live.blocks.set(ev.index, { item, md, text: ev.content_block.text || '', state: {} });
      } else if (type === 'tool_use' || type === 'server_tool_use') {
        this.demoteTurnTexts();
      }
    } else if (ev.type === 'content_block_delta' && this.live) {
      const block = this.live.blocks.get(ev.index);
      if (block && ev.delta && ev.delta.type === 'text_delta') {
        block.text += ev.delta.text || '';
        this.scheduleLiveRender();
      }
    }
  }

  /** At most one render per frame, and none while the cell is collapsed: it draws when shown again. */
  scheduleLiveRender() {
    if (this.renderTimer || this.chatHidden) return;
    this.renderTimer = this.frame(() => {
      this.renderTimer = 0;
      if (!this.live || this.chatHidden) return;
      for (const b of this.live.blocks.values()) {
        if (b.md.classList.contains('streaming')) renderMarkdownLive(b.md, b.text, b.state);
      }
      this.scroll();
    });
  }

  /** Swaps the oldest still-streaming block of this message for its final text. */
  takeLiveText(msgId) {
    if (!this.live || this.live.msgId !== msgId) return null;
    for (const [idx, b] of this.live.blocks) {
      if (b.md.classList.contains('streaming')) {
        this.live.blocks.delete(idx);
        b.md.classList.remove('streaming');
        return b;
      }
    }
    return null;
  }

  finishLive() {
    if (!this.live) return;
    for (const b of this.live.blocks.values()) {
      b.md.classList.remove('streaming');
      renderMarkdown(b.md, b.text);
    }
    this.live = null;
  }

  containerFor(parentToolUseId) {
    if (!parentToolUseId) return null;
    const t = this.tools.get(parentToolUseId);
    if (!t) return null;
    if (!t.sub) {
      t.sub = h('div', { class: 'subagent' });
      t.item.append(t.sub);
    }
    return t.sub;
  }

  onAssistant(m, replay) {
    const msg = m.message || {};
    this.noteUsage(m);
    // A local command (/context, /usage...) is answered by the CLI itself, as text in a synthetic message. Its
    // /compact answer repeats the status notice that was already shown.
    if (m.local_command_run && m.local_command_run.command === 'compact') return;
    const limit = usageLimitText(m);
    if (limit) return this.showUsageLimit(limit, replay);
    const parent = this.containerFor(m.parent_tool_use_id);
    for (const block of msg.content || []) {
      if (block.type === 'text') {
        if (!block.text) continue;
        // When the text was written, for the reply's time stamp.
        const ts = String(replay ? Date.parse(m.timestamp) : Date.now());
        const live = !replay && !parent ? this.takeLiveText(msg.id) : null;
        if (live) {
          renderMarkdown(live.md, block.text);
          live.item.dataset.ts = ts;
        } else {
          const md = h('div', { class: 'md' });
          renderMarkdown(md, block.text);
          const item = this.append(h('div', { class: parent ? 'item text narration' : 'item text' }, md), parent);
          if (!parent) {
            item.dataset.ts = ts;
            this.turnTexts.push(item);
          }
        }
        if (!parent && !this.replayingEarlier && block.text.trim()) {
          this.lastSaid = { text: block.text.trim().slice(-2000), at: Number(ts) };
          this.lastSaidOpen = false;
          if (this.wmView) this.renderProgress();
        }
      } else if (block.type === 'thinking') {
        if (!block.thinking) continue;
        const md = h('div', { class: 'md' });
        renderMarkdown(md, block.thinking);
        this.append(h('details', { class: 'item thinking', open: this.backend === 'hermes' }, h('summary', { text: 'Thinking' }), md), parent);
      } else if (block.type === 'tool_use' || block.type === 'server_tool_use') {
        this.addTool(block, parent);
      }
    }
  }

  /**
   * Out of plan usage: one card instead of Claude's synthetic reply plus the turn's error. A card with
   * nothing but prompts and notices after it is moved down and counted again rather than repeated.
   */
  showUsageLimit(text, replay) {
    this.limitHit = true;
    const [title, ...rest] = text.split(/\s+[·•]\s+/);
    const reset = rest.join(' · ').replace(/^resets\b/i, 'Resets');
    const cards = this.msgs.querySelectorAll(':scope > .limit-card');
    let card = cards[cards.length - 1];
    for (let n = card && card.nextElementSibling; n; n = n.nextElementSibling) {
      if (!n.matches('.notice, .user')) { card = null; break; }
    }
    if (card) {
      card._count = (card._count || 1) + 1;
      card.querySelector('.limit-count').textContent = `×${card._count}`;
      this.append(card);
    } else {
      card = this.append(h('div', { class: 'item limit-card' },
        h('span', { class: 'limit-icon' }, icon('watch')),
        h('div', { class: 'limit-main' }, h('div', { class: 'limit-title' }), h('div', { class: 'limit-reset' })),
        h('span', { class: 'limit-count' }),
        h('button', { class: 'btn limit-api', onclick: () => this.switchToApi() }),
        h('button', { class: 'btn limit-usage', text: 'Plan usage', onclick: () => { usagePill.focus(); refreshUsage(this); } })));
    }
    // Offered on the latest limit hit only, not on old ones or those in the transcript.
    for (const old of this.msgs.querySelectorAll('.limit-card[data-live]')) if (old !== card) this.retireLimitCard(old);
    if (replay) delete card.dataset.live;
    else card.dataset.live = '';
    const api = card.querySelector('.limit-api');
    labelLimitApi(api);
    api.classList.toggle('hidden', replay || this.backend !== 'claude' || this.apiMode || this.procOnApi || this.onKeyAlways());
    card.querySelector('.limit-title').textContent = title || 'Usage limit reached';
    card.querySelector('.limit-reset').textContent = reset;
    if (!replay && this.backend === 'claude' && !this.apiMode && !this.procOnApi && !this.onKeyAlways() && this.apiSource !== 'ANTHROPIC_API_KEY') {
      if (!card.querySelector('.limit-resume')) {
        card.querySelector('.limit-main').append(h('label', { class: 'limit-resume' },
          h('input', { type: 'checkbox', onchange: e => this.setLimitAutoContinue(e.target.checked) }),
          h('span', {}, 'Continue when usage is back', h('span', { class: 'limit-resume-at' }))));
      }
      card.querySelector('.limit-resume').classList.remove('hidden');
      this.setLimitResume(this.limitAutoContinue); // on by default, so AFK sessions carry on too; a chat the user unchecked stays stopped
      scheduleUsageRefresh(this);
    }
  }

  /** A user's opt-out lasts for this open chat, across further usage errors; it is never saved. */
  setLimitAutoContinue(on) {
    this.limitAutoContinue = on;
    this.setLimitResume(on);
  }

  /** Arms or disarms carrying on by itself once the plan's usage is back (checkLimitResumes). */
  setLimitResume(on) {
    // With no reset known, the first look at usage waits a few minutes rather than sending at once.
    const known = this.limitResetAt > Date.now() ? this.limitResetAt : 0; // a past reset says nothing about this limit
    this.limitResume = on ? { resetsAt: Math.max(known, usageResetAt()) || Date.now() + LIMIT_RESUME_UNKNOWN_MS } : null;
    this.drawLimitResume();
    if (on) watchLimitResumes();
  }

  drawLimitResume() {
    const at = this.limitResume && this.limitResume.resetsAt;
    for (const label of this.msgs.querySelectorAll('.limit-resume')) {
      label.querySelector('input').checked = this.limitAutoContinue;
      label.querySelector('.limit-resume-at').textContent = at > Date.now()
        ? `Continuing at ${new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : '';
      label.title = this.limitAutoContinue ? 'Uncheck to keep this chat stopped when usage returns' : 'Check to continue this chat when usage returns';
    }
  }

  retireLimitCard(card) {
    delete card.dataset.live;
    card.querySelector('.limit-api').classList.add('hidden');
    const resume = card.querySelector('.limit-resume');
    if (resume) resume.classList.add('hidden');
  }

  /** Text followed by a tool call is Claude narrating its work, not its answer. */
  demoteTurnTexts() {
    for (const item of this.turnTexts) item.classList.add('narration');
    this.turnTexts = [];
  }

  /** Ends a turn: the text after the last tool call is Claude's reply. */
  closeTurn(isReply) {
    const items = this.turnTexts;
    this.turnTexts = [];
    if (!isReply || !items.length) {
      // `tail`: the last words of a stopped or failed turn stay visible when only replies are shown.
      for (const item of items) item.classList.add('narration', 'tail');
      return;
    }
    for (const item of items) item.classList.add('reply');
    const time = stamp(Number(items[items.length - 1].dataset.ts));
    if (time) items[0].prepend(time);
    const last = items[items.length - 1].querySelector('.md');
    const text = last ? last.textContent.trim() : '';
    mcpNoteReply(this, items.map(i => (i.querySelector('.md') || {})._src || '').filter(Boolean).join('\n\n') || text);
    if (text) {
      this.lastReply = firstLine(text, 140);
      renderSidebar();
    }
    // A copy button for the reply's Markdown source, shown when the reply is hovered.
    const copy = h('button', { class: 'msg-action', title: 'Copy this reply as Markdown' }, icon('copy'), 'Copy');
    copy.addEventListener('click', () => {
      const source = items.map(i => (i.querySelector('.md') || {})._src || '').filter(Boolean).join('\n\n');
      // Markdown as plain text for editors and chats; the rendered reply as HTML for Teams and Office.
      const box = document.createElement('div');
      for (const i of items) { const md = i.querySelector('.md'); if (md) box.append(md.cloneNode(true)); }
      copyText(source, cleanHtml(box)).then(() => { copy.lastChild.textContent = 'Copied'; setTimeout(() => { copy.lastChild.textContent = 'Copy'; }, 1500); });
    });
    items[items.length - 1].append(h('div', { class: 'reply-actions' }, copy));
  }

  addTool(block, parent) {
    const name = block.name || 'tool';
    if (!parent && !this.replayingEarlier) {
      this.demoteTurnTexts();
      this.turnTools++;
      this.currentTool = { id: block.id, name, summary: toolSummary(name, block.input, this.cwd) };
      this.trackTaskCall(block);
      this.renderProgress();
    }
    if (name === 'AskUserQuestion' && !parent) return this.addQuestion(block);
    const summary = h('summary', null,
      h('span', { class: 'tname', text: name }),
      h('span', { class: 'targ', text: toolSummary(name, block.input, this.cwd) }));
    const body = h('div', { class: 'tool-body' });
    const item = h('details', { class: 'item tool pending' }, summary, body);
    // The body (input, diff, output) is built when the tool is first opened: most never are.
    const t = { item, body, name, input: block.input, outputs: [], patch: null, built: false };
    item.addEventListener('toggle', () => { if (item.open) this.buildTool(t); });
    if (name === 'TodoWrite') {
      item.open = true;
      this.buildTool(t);
    }
    this.tools.set(block.id, t);
    this.openTools.add(block.id);
    this.append(item, parent);
    // Images a session shares show under the call, at every detail level, and again when the transcript is restored.
    const shared = isImageShare(name) ? sharedImagePaths(block.input) : [];
    if (shared.length) this.append(sharedImages(shared, block.input.caption, this.cwd), parent);
  }

  buildTool(t) {
    if (t.built) return;
    t.built = true;
    t.body.append(toolRow('in', (t.patch && patchView(t.patch)) || toolInputView(t.name, t.input)));
    for (const make of t.outputs) t.body.append(make());
    t.outputs = [];
  }

  /** Claude's questions and the answers given: a small collapsible record, shown even in the replies-only view. */
  addQuestion(block) {
    const questions = block.input && Array.isArray(block.input.questions) ? block.input.questions : [];
    const first = questions[0] || {};
    const more = questions.length > 1 ? `  (+${questions.length - 1} more)` : '';
    const answerEl = h('span', { class: 'qa-a', text: 'Waiting for your answer…' });
    const summary = h('summary', null, icon('comment-discussion'), h('span', { class: 'qa-q', text: (first.question || 'Question') + more }), answerEl);
    const body = h('div', { class: 'qa-body' });
    const t = { item: h('details', { class: 'item qa pending' }, summary, body), body, name: 'AskUserQuestion', qa: { questions, answerEl } };
    this.renderQuestion(t, null);
    this.tools.set(block.id, t);
    this.openTools.add(block.id);
    this.append(t.item);
  }

  /** `result` is the tool's structured result ({ answers: { question: "label, label" } }) when Claude sent one. */
  answerQuestion(t, block, result) {
    t.item.classList.remove('pending');
    let answers = result && result.answers && typeof result.answers === 'object' ? result.answers : null;
    if (!answers && !block.is_error) answers = parseAnswers(toolResultText(block.content));
    const given = answers ? t.qa.questions.map(q => answers[q.question]).filter(a => typeof a === 'string' && a) : [];
    if (block.is_error || !given.length) {
      t.item.classList.add('skipped');
      t.qa.answerEl.textContent = 'Skipped';
      return;
    }
    t.qa.answerEl.textContent = given.join(' · ');
    this.renderQuestion(t, answers);
  }

  renderQuestion(t, answers) {
    t.body.replaceChildren(...t.qa.questions.map(q => {
      const options = Array.isArray(q.options) ? q.options : [];
      const answer = answers && typeof answers[q.question] === 'string' ? answers[q.question] : null;
      const { chosen, other } = answer == null ? { chosen: new Set(), other: '' } : splitAnswer(answer, options);
      return h('div', { class: 'qa-block' },
        q.header ? h('div', { class: 'qa-head', text: q.header }) : null,
        h('div', { class: 'qa-question', text: q.question || '' }),
        h('ul', { class: 'qa-options' }, options.map(opt => h('li', { class: chosen.has(opt.label) ? 'chosen' : '' },
          icon(chosen.has(opt.label) ? 'pass-filled' : 'circle-large-outline'), opt.label,
          opt.description ? h('span', { class: 'desc', text: ` — ${opt.description}` }) : null))),
        other ? h('div', { class: 'qa-other' }, h('span', { class: 'desc', text: 'Other: ' }), other) : null);
    }));
  }

  /** A finished turn has no tool calls left running. */
  settleTools() {
    for (const id of this.openTools) {
      const t = this.tools.get(id);
      if (!t) continue;
      if (t.qa && t.item.classList.contains('pending')) t.qa.answerEl.textContent = 'No answer';
      t.item.classList.remove('pending');
    }
    this.openTools.clear();
    this.currentTool = null;
  }

  onUser(m, replay) {
    const msg = m.message || {};
    if (m.isMeta || m.isCompactSummary) {
      if (m.isCompactSummary) this.notice('Conversation compacted');
      return;
    }
    const parent = this.containerFor(m.parent_tool_use_id);
    const content = typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : msg.content || [];
    const texts = [];
    const images = [];
    let omitted = 0; // images of a restored transcript, whose data the backend leaves out
    // The structured result is per message, so it can only be matched to a lone tool_result.
    const lone = content.filter(b => b.type === 'tool_result').length === 1;
    const structured = lone ? m.tool_use_result || m.toolUseResult : null;
    for (const block of content) {
      if (block.type === 'tool_result') {
        this.settleTaskCreate(block);
        if (this.currentTool && this.currentTool.id === block.tool_use_id) {
          this.currentTool = null;
          this.renderProgress();
        }
        const t = this.tools.get(block.tool_use_id);
        if (!t) continue;
        this.openTools.delete(block.tool_use_id);
        if (t.qa) { this.answerQuestion(t, block, structured); continue; }
        const text = toolResultText(block.content);
        t.item.classList.remove('pending');
        t.item.classList.add(block.is_error ? 'err' : 'ok');
        // An Edit's result carries the real patch, with line numbers; it replaces the computed diff.
        if (structured && t.name === 'Edit' && Array.isArray(structured.structuredPatch) && structured.structuredPatch.length) {
          t.patch = structured.structuredPatch;
          const view = t.built && patchView(t.patch);
          if (view) t.body.querySelector('.tool-row').lastElementChild.replaceWith(view);
        }
        if (text) {
          const make = () => toolRow('out', longPre(text), block.is_error ? 'err' : '');
          if (t.built) t.body.append(make());
          else t.outputs.push(make);
        }
      } else if (block.type === 'text' && block.text) {
        const text = block.text;
        if (text.startsWith('[Request interrupted')) this.notice('Interrupted');
        else if (/^\s*<(command-|local-command-|system-reminder|task-notification|ide_)/.test(text) || text.startsWith(TASK_HINT_PREFIX) || text.startsWith(ONE_SENTENCE_PREFIX)) continue;
        else if (text.startsWith(RESUME_PROMPT)) { if (this.replaying) this.notice(RESUME_NOTICE); } // live, resumeAfterRestart said so
        else if (text.startsWith(AFK_PREFIX)) { if (this.replaying) this.notice('AFK: HQ messaged the session while you were away.'); }
        else texts.push(text);
      } else if (block.type === 'image') {
        const url = imageBlockUrl(block.source);
        if (url) images.push(url);
        else if (block.source && block.source.data === '') omitted++;
      }
    }
    // Live prompts are drawn when sent; only a restored transcript needs them drawn here.
    if (replay && !parent && (texts.length || images.length || omitted)) {
      this.closeTurn(true);
      this.sealTasks(); // a replay has no turn start, so each prompt closes the list before it
      const text = texts.join('\n');
      const viaHq = texts.length === 1 && !images.length && !omitted && isMcpMessage(text);
      this.append(viaHq ? mcpBubble(text, Date.parse(m.timestamp)) : userBubble(text, images, Date.parse(m.timestamp), omitted));
      if (!this.title) this.title = firstLine(text, 90) || 'Image';
    } else if (!replay && !parent && !m.isSynthetic && this.remoteState === 'on') {
      // A prompt typed on the phone or on claude.ai/code arrives like this; HQ's own prompts were drawn when sent.
      for (const text of texts) {
        const i = this.sentPrompts.indexOf(text);
        if (i >= 0) {
          this.sentPrompts.splice(0, i + 1);
          continue;
        }
        const bubble = userBubble(text, [], Date.now());
        bubble.querySelector('.bubble').prepend(h('span', { class: 'remote-tag', text: 'Remote' }));
        this.append(bubble);
      }
    }
  }

  onResult(m) {
    const local = !!m.local_command; // /compact and other commands the CLI answers itself
    // A prompt sent during a turn can be read in it or start the next one, so it is kept through one more result.
    this.queuedTexts = this.queuedTexts.filter(q => q.results++ < 1);
    this.clearForceNote();
    this.finishLive();
    this.closeTurn(m.subtype === 'success' && !m.is_error);
    this.lastTurnOk = m.subtype === 'success' && !m.is_error;
    this.settleTools();
    this.pruneTaskProgress();
    this.trimLiveChat();
    for (const id of [...this.pending.keys()]) this.dropPrompt(id); // a finished turn has nothing left to approve
    if (m.is_error && m.subtype !== 'error_during_execution') {
      const detail = m.result || (m.errors && m.errors.join('\n')) || m.subtype;
      if (!this.limitHit && !LIMIT_TEXT.test(String(detail))) {
        const note = this.notice(`Error: ${detail}`, true);
        if (this.backend === 'hermes' && HERMES_BROKEN.test(String(detail))) this.offerRevive(note);
      }
      if (this.backend === 'claude' && this.procOnApi && /invalid api key/i.test(String(detail))) {
        this.notice(`HQ's API key (${app.apiKeyHint}) was refused. Replace it in Settings > API key for API credits.`, true);
      } else if (this.backend === 'claude' && LOGIN_TEXT.test(String(detail)) && !this.quiet) checkClaudeSetup({ force: true });
    }
    this.noteResult(m);
    if (this.compacting) this.setCompacting(false);
    this.setWrapUp(null);
    if (!local && typeof m.duration_ms === 'number') this.lastDuration = `${(m.duration_ms / 1000).toFixed(1)}s`;
    this.renderMeta();
    this.setStatus('idle');
    if (this.quiet) { // a turn the old window already saw end
      this.refreshState();
      this.syncTitle();
      return;
    }
    if (!local) {
      if (this.wmView && this.bgTasks.length) this.wmNews = true;
      this.markUnread();
      notifyTurnDone(this, m);
    }
    this.refreshState();
    // Claude's plan usage; Hermes turns and turns on an API key do not touch it.
    if (this.backend === 'claude' && !this.procOnApi) scheduleUsageRefresh(this);
    this.syncTitle();
    if (!local) mcpTurnEnded(this);
    afkTurnEnded(this, m, local);
  }

  onControlResponse(m) {
    const response = m.response || {};
    const resolve = this.controls.get(response.request_id);
    if (!resolve) return;
    this.controls.delete(response.request_id);
    resolve(response);
  }

  onExit(m) {
    const wasRunning = this.status === 'running';
    this.queuedTexts = []; // a new process starts from the transcript
    const forced = this.forced;
    this.forced = false;
    this.clearForceNote();
    // Claude died before it answered the last prompt (a failed --resume, say): the prompt goes back to the composer.
    const lost = this.lastSent;
    this.lastSent = null;
    this.proc = null;
    clearTimeout(this.ctx.timer); // nothing is left to ask
    this.ctx.timer = 0;
    this.procHosted = false;
    for (const resolve of this.controls.values()) resolve(null);
    this.controls.clear();
    this.finishLive();
    this.closeTurn(false);
    for (const id of [...this.pending.keys()]) this.dropPrompt(id);
    this.settleTools();
    for (const t of this.tools.values()) t.item.classList.remove('bg');
    this.bgTasks = []; // they ran inside this claude, so they ended with it
    this.compacting = false;
    this.setWrapUp(null);
    this.procOnApi = false;
    this.apiSource = null; // the next process reports its own
    this.renderApi();
    this.remoteState = this.remoteState === 'policy' ? 'policy' : 'off'; // the claude.ai session ended with the process
    this.remoteUrl = null;
    this.renderRemote();
    this.renderContext();
    mcpTurnEnded(this);
    if (this.quietExit) { // /clear ended it: the cell starts over, so nothing is said
      this.quietExit = false;
      this.setStatus('idle');
    } else if (forced) {
      this.notice(`Stopped. ${this.agent} resumes this session when you send a message.`);
      this.setStatus('idle');
    } else if (m.code !== 0 && m.code != null) {
      const tail = (m.stderr || []).slice(-8).join('\n');
      const note = this.notice(`${this.agent} exited with code ${m.code}${tail ? '\n' + tail : ''}`, true);
      if (this.backend === 'hermes') this.offerRevive(note);
      if (lost) this.unsend(lost, true);
      this.setStatus('exited');
    } else {
      this.setStatus(wasRunning ? 'exited' : 'idle');
    }
    if (this.exitWaiter) this.exitWaiter();
  }

  // ---------- prompts: permission, questions, plan approval ----------

  onControlRequest(m) {
    const req = m.request || {};
    if (req.subtype === 'hermes_masked_prompt' && this.backend === 'hermes') return this.addMaskedCard(m.request_id, req);
    if (req.subtype !== 'can_use_tool') {
      if (this.quiet) return; // refused, and said so, before HQ restarted
      // Hooks and SDK MCP servers are never registered by HQ, so refuse anything else, and say so.
      this.write({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: `HQ does not handle ${req.subtype}` } });
      this.notice(`${this.agent} sent a request that HQ does not handle (${req.subtype || 'unknown'}), and HQ refused it.`, true);
      return;
    }
    let card;
    if (req.tool_name === 'AskUserQuestion') card = this.questionCard(m.request_id, req);
    else if (req.tool_name === 'ExitPlanMode') card = this.planCard(m.request_id, req);
    else card = this.permissionCard(m.request_id, req);
    card.dataset.kind = req.tool_name === 'AskUserQuestion' ? 'question' : req.tool_name === 'ExitPlanMode' ? 'plan' : 'permission';
    card.afkReq = req;
    this.pending.set(m.request_id, card);
    this.prompts.append(card);
    this.syncPromptsBar(); // a card arriving while minimized only updates the count; it does not reopen the area
    this.unread = false;
    this.refreshState();
    if (this.quiet) { card.replayed = true; return; } // applyReplay rings once for those still open
    this.armPrompt(m.request_id, req, card);
  }

  /**
   * A Hermes masked prompt (hermes.rs `masked_prompt`): a sudo password, a skill's credential, a
   * vault unlock, login or one-time code. Only the user answers it: AFK, the deputy and other
   * sessions never see it (afkHandle and deputyCovers skip `masked`), and the value goes only to Hermes.
   */
  addMaskedCard(requestId, req) {
    const card = this.maskedCard(requestId, req);
    card.dataset.kind = 'masked';
    card.afkReq = { display_name: String(req.title || 'a masked prompt') }; // for the notification only
    this.pending.set(requestId, card);
    this.prompts.append(card);
    this.syncPromptsBar();
    this.unread = false;
    this.refreshState();
    if (this.quiet) { card.replayed = true; return; }
    this.armPrompt(requestId, card.afkReq, card);
  }

  maskedCard(requestId, req) {
    const fields = (Array.isArray(req.fields) ? req.fields : []).filter(f => f && typeof f.name === 'string' && f.name);
    const inputs = fields.map(f => {
      // Never remembered, filled in or spell-checked by the webview.
      const input = h('input', { type: f.masked === false ? 'text' : 'password', autocomplete: f.masked === false ? 'off' : 'new-password',
        spellcheck: 'false', autocapitalize: 'off', 'aria-label': String(f.label || f.name), placeholder: String(f.label || f.name) });
      input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
      return input;
    });
    const clear = () => inputs.forEach(i => { i.value = ''; });
    const submit = () => {
      const values = {};
      fields.forEach((f, i) => { values[f.name] = inputs[i].value; });
      if (!fields.length || inputs.every(i => !i.value)) return; // nothing typed: Skip says no
      clear();
      this.answer(requestId, { values });
    };
    const skip = () => { clear(); this.answer(requestId, { skip: true }); };
    const card = h('div', { class: 'prompt masked-prompt' },
      h('div', { class: 'prompt-title' }, h('span', { class: 'pt-main' }, icon('lock'), ' ', String(req.title || 'Hermes needs a value'))),
      req.message ? h('div', { class: 'mp-message', text: String(req.message) }) : null,
      fields.map((f, i) => h('label', { class: 'mp-field' }, h('span', { class: 'mp-label', text: String(f.label || f.name) }), inputs[i])),
      h('div', { class: 'mp-note', text: 'Goes only to Hermes: HQ does not keep it, and the model never sees it.' }),
      h('div', { class: 'actions' },
        h('button', { class: 'btn primary', onclick: submit }, 'Submit'),
        h('button', { class: 'btn', onclick: skip }, 'Skip')));
    if (inputs[0]) setTimeout(() => { if (card.isConnected && !this.promptsMin) inputs[0].focus(); }, 0);
    return card;
  }

  /** Starts AFK's watch over a prompt card and asks for the user. */
  armPrompt(requestId, req, card) {
    card.armedAt = Date.now();
    afkWatch(this, requestId, card);
    invoke('request_attention').catch(() => {});
    notifyWaiting(this, req, requestId, card);
  }

  /** Folds the prompts area to its bar, or opens it again. Only a class changes, so nothing is re-rendered. */
  setPromptsMin(min) {
    if (min === this.promptsMin || (min && !this.pending.size)) return;
    this.promptsMin = min;
    this.syncPromptsBar();
    if (min && this.prompts.contains(this.el.ownerDocument.activeElement)) this.input.focus();
  }

  /** The bar's count and wording, and the area's class. The area resets to open once the last card is answered. */
  syncPromptsBar() {
    const n = this.pending.size;
    if (!n) this.promptsMin = false;
    const min = this.promptsMin;
    this.el.classList.toggle('prompts-min', min);
    this.promptsBar.classList.toggle('hidden', !n);
    this.promptsBar.setAttribute('aria-expanded', String(!min));
    if (n) {
      const kinds = new Set([...this.pending.values()].map(c => c.dataset.kind));
      const noun = kinds.size > 1 || kinds.has('masked') ? 'prompt' : kinds.has('question') ? 'question' : kinds.has('plan') ? 'plan' : 'permission request';
      const label = n === 1 && noun === 'plan' ? 'Plan waiting for approval' : `${n} ${noun}${n === 1 ? '' : 's'} waiting`;
      this.promptsBar.querySelector('.pb-text').textContent = `${label} — ${min ? 'show' : 'hide'}`;
      this.promptsBar.title = min ? 'Show the prompts again' : 'Minimize the prompts to read the chat; typed answers are kept';
      const chev = this.promptsBar.firstElementChild;
      chev.classList.toggle('codicon-chevron-up', min);
      chev.classList.toggle('codicon-chevron-down', !min);
    }
    this.scheduleScroll(); // the chat grew or shrank; stay at the bottom if it was there
  }

  dropPrompt(requestId) {
    const card = this.pending.get(requestId);
    if (card) {
      afkUnwatch(card);
      deputyUnwatch(card);
      card.remove();
    }
    this.pending.delete(requestId);
    this.syncPromptsBar();
    this.refreshState();
    // A question from HQ's tools (mcp.js) learns it was withdrawn.
    if (card && card.onDrop) {
      const onDrop = card.onDrop;
      card.onDrop = null;
      onDrop();
    }
  }

  answer(requestId, response) {
    this.respond(requestId, response);
    this.dropPrompt(requestId);
  }

  permissionCard(requestId, req) {
    const input = req.input || {};
    const name = req.display_name || req.tool_name;
    // Expand gives the card the whole cell (the chat hides), for a long command in a small cell.
    const grow = h('button', { class: 'icon-btn prompt-grow', title: 'Show it all: give this card the whole cell', 'aria-label': 'Expand' }, icon('screen-full'));
    grow.addEventListener('click', () => {
      const on = this.el.classList.toggle('prompts-max');
      grow.replaceChildren(icon(on ? 'screen-normal' : 'screen-full'));
      grow.title = on ? 'Show the chat again' : 'Show it all: give this card the whole cell';
    });
    this.el.classList.remove('prompts-max');
    // Shell cards show the command in the preview below, so a description that repeats it is dropped.
    const isShell = req.tool_name === 'Bash' || req.tool_name === 'PowerShell';
    const cmdText = String(input.command || '').replace(/\s+/g, ' ').trim();
    const descText = String(req.description || '').replace(/\s+/g, ' ').trim();
    const descRepeatsCmd = isShell && descText && (cmdText.includes(descText.slice(0, 40)) || descText.length > 120);
    const title = h('div', { class: 'prompt-title' }, h('span', { class: 'pt-main' }, `Allow ${name}?`,
      descText && !descRepeatsCmd ? h('span', { class: 'targ', text: '  ' + descText }) : null), grow);
    let preview;
    if (req.tool_name === 'Edit' || req.tool_name === 'MultiEdit') {
      preview = h('div', { class: 'preview' }, h('div', { text: relPath(input.file_path, this.cwd) }), toolInputView(req.tool_name, input));
    } else if (req.tool_name === 'Bash' || req.tool_name === 'PowerShell') {
      preview = h('pre', { class: 'sh' }, shellView(input.command || ''));
    } else if (req.tool_name === 'Write') {
      const lines = String(input.content || '').split('\n');
      const shown = lines.slice(0, 30).join('\n') + (lines.length > 30 ? `\n… ${lines.length - 30} more lines` : '');
      preview = h('div', { class: 'preview' }, h('div', { text: relPath(input.file_path, this.cwd) }), h('div', { class: 'diff' }, h('div', { class: 'add', text: shown })));
    } else {
      preview = h('pre', { text: JSON.stringify(input, null, 2) });
    }
    const reason = req.decision_reason ? h('div', { class: 'desc', text: String(req.decision_reason) }) : null;

    const feedback = h('input', { type: 'text', placeholder: `No — tell ${this.agent} what to do instead (optional), then Enter` });
    const allow = () => this.answer(requestId, { behavior: 'allow', updatedInput: input });
    // A setMode suggestion would move the session out of SESSION_MODE, so only rule suggestions are offered.
    const suggestions = Array.isArray(req.permission_suggestions) ? req.permission_suggestions.filter(x => x && x.type !== 'setMode') : [];
    const allowAlways = () => this.answer(requestId, { behavior: 'allow', updatedInput: input, updatedPermissions: suggestions });
    const deny = () => this.answer(requestId, { behavior: 'deny', message: feedback.value.trim() || 'The user denied this tool use.' });
    feedback.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); deny(); } });

    const choices = [choice('1', 'Yes', null, allow)];
    if (suggestions.length) {
      choices.push(choice('2', suggestionLabel(suggestions), null, allowAlways));
      choices[1].title = suggestionLabel(suggestions); // shortened when the choices sit in one row
    }
    choices.push(choice(String(choices.length + 1), 'No', null, deny));

    const card = h('div', { class: 'prompt' }, title, reason, preview, h('div', { class: 'choices' }, choices), feedback);
    card.feedback = feedback;
    card.hotkeys = choices.map(c => c.run);
    card.notifyAnswers = { approve: allow, deny };
    return card;
  }

  questionCard(requestId, req) {
    const input = req.input || {};
    const questions = Array.isArray(input.questions) ? input.questions : [];
    const picks = questions.map(() => new Set());
    const others = [];
    let focusedQ = 0; // the question the number keys answer
    const focusQuestion = (i, reveal) => {
      focusedQ = i;
      blocks.forEach((b, k) => b.classList.toggle('qfocus', questions.length > 1 && k === i));
      // Moved on by an answer: bring the next question into the list's own scroll, if it is below it.
      if (reveal && blocks[i].scrollIntoView) blocks[i].scrollIntoView({ block: 'nearest' });
    };
    // After a single-choice answer the number keys move on to the next question that has none yet.
    const nextOpen = qi => {
      for (let k = 1; k < questions.length; k++) {
        const i = (qi + k) % questions.length;
        if (!picks[i].size && !others[i].value) return i;
      }
      return qi;
    };
    const blocks = questions.map((q, qi) => {
      const buttons = (q.options || []).map((opt, oi) => {
        const b = choice(String(oi + 1), opt.label, opt.description, () => {
          if (q.multiSelect) {
            picks[qi].has(opt.label) ? picks[qi].delete(opt.label) : picks[qi].add(opt.label);
          } else {
            picks[qi].clear();
            picks[qi].add(opt.label);
            others[qi].value = '';
          }
          buttons.forEach(btn => btn.classList.toggle('selected', picks[qi].has(btn.dataset.label)));
          if (!q.multiSelect && questions.length === 1) submit();
          else if (!q.multiSelect) focusQuestion(nextOpen(qi), true);
        });
        b.dataset.label = opt.label;
        return b;
      });
      others[qi] = h('input', { type: 'text', placeholder: 'Other…' });
      others[qi].addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
      const block = h('div', { class: 'qblock' },
        q.header ? h('div', { class: 'qhead', text: q.header }) : null,
        h('div', { class: 'prompt-title', text: q.question }),
        h('div', { class: 'choices' }, buttons),
        others[qi]);
      block.addEventListener('pointerdown', () => focusQuestion(qi));
      block.addEventListener('focusin', () => focusQuestion(qi));
      return block;
    });
    focusQuestion(0);
    const submit = () => {
      const answers = {};
      questions.forEach((q, qi) => {
        const other = others[qi].value.trim();
        const chosen = [...picks[qi]];
        if (other) chosen.push(other);
        answers[q.question] = chosen.join(', ');
      });
      this.answer(requestId, { behavior: 'allow', updatedInput: { ...input, answers } });
    };
    const skip = () => this.answer(requestId, { behavior: 'deny', message: 'The user declined to answer.' });
    // The questions scroll in a list of their own, so Submit and Skip stay in view however many wait.
    const card = h('div', { class: 'prompt' }, h('div', { class: 'qlist' }, blocks),
      h('div', { class: 'actions' },
        h('button', { class: 'btn primary', onclick: submit }, 'Submit'),
        h('button', { class: 'btn', onclick: skip }, 'Skip')));
    card.hotkeys = Array.from({ length: 9 }, (_, i) => () => {
      const button = blocks[focusedQ].querySelectorAll('.choice')[i];
      if (button) button.click();
    });
    return card;
  }

  planCard(requestId, req) {
    const input = req.input || {};
    const plan = h('div', { class: 'preview md' });
    renderMarkdown(plan, input.plan || '');
    const feedback = h('textarea', { rows: '2', placeholder: 'Keep planning — tell Claude what to change (optional)' });
    const approve = () => {
      this.answer(requestId, { behavior: 'allow', updatedInput: input });
      this.restoreMode();
    };
    const keepPlanning = () => this.answer(requestId, { behavior: 'deny', message: feedback.value.trim() || 'The user wants to keep planning.' });
    const choices = [
      choice('1', 'Yes', null, approve),
      choice('2', 'No, keep planning', null, keepPlanning),
    ];
    const card = h('div', { class: 'prompt' }, h('div', { class: 'prompt-title', text: 'Ready to code? Here is Claude\'s plan:' }), plan, h('div', { class: 'choices' }, choices), feedback);
    card.hotkeys = choices.map(c => c.run);
    card.notifyAnswers = { approve, deny: keepPlanning }; // back to SESSION_MODE, like Yes
    return card;
  }

  // ---------- history ----------

  /**
   * Draws the transcript, in slices that give the event loop back so a long one does not freeze
   * the window. A collapsed cell waits until it is opened. Only the newest part is loaded; an
   * earlier part is fetched on request ("Load earlier").
   */
  loadHistory() {
    if (!this.sessionId || this.historyLoading) return this.historyLoading;
    this.historyLoading = this.drawHistory().finally(() => { this.historyLoading = null; });
    return this.historyLoading;
  }

  async drawHistory() {
    let chunk = { lines: [], start: 0 };
    try {
      chunk = await invoke(TRANSCRIPT_COMMANDS[this.backend], { sessionId: this.sessionId, cwd: this.cwd, before: null });
    } catch (err) {
      this.notice(`Could not load history: ${err}`, true);
    }
    let lines = Array.isArray(chunk.lines) ? chunk.lines : [];
    this.historyStart = Number(chunk.start) || 0;
    if (this.historyUntil) {
      lines = lines.filter(l => !(lineTime(l) >= this.historyUntil));
      // A long-running hosted process can fill whole chunks after its start: page back to what precedes it.
      while (!lines.length && this.historyStart > 0) {
        let earlier;
        try {
          earlier = await invoke(TRANSCRIPT_COMMANDS[this.backend], { sessionId: this.sessionId, cwd: this.cwd, before: this.historyStart });
        } catch { break; }
        const start = Number(earlier.start) || 0;
        if (start >= this.historyStart) break;
        this.historyStart = start;
        lines = (Array.isArray(earlier.lines) ? earlier.lines : []).filter(l => !(lineTime(l) >= this.historyUntil));
      }
    }
    const prevStick = this.stickToBottom;
    this.stickToBottom = false;
    this.replaying = true;
    const last = await this.replayLines(lines);
    this.replaying = false;
    this.closeTurn(true);
    this.settleTools();
    this.drawProgress();
    if (this.catchUp) catchupApply(this);
    this.renderContext();
    if (this.ctx.tokens != null && !this.ctx.info) this.scheduleContextRefresh(); // a resumed session: the ring learns its window
    this.stickToBottom = prevStick;
    this.setTitle(this.title);
    saveState(); // keeps a title recovered from the transcript
    if (this.historyStart > 0) this.msgs.prepend(this.earlierNote());
    if (this.fork) this.notice('Forked: your first message starts a copy of this session. The original is left as it was.');
    else if (this.missing) this.notice('The folder of this session is missing, so the session cannot continue. Use "Locate folder…" below, or close it.');
    else if (!this.resumeAfterUpdate && !this.reattaching) this.notice(lines.length ? `Session restored. ${this.agent} resumes when you send a message.` : 'Session restored (no history found).');
    if (last && endsMidTurn(last) && !this.resumeAfterUpdate && !this.reattaching) this.notice('The last turn was interrupted when HQ closed.');
    if (this.resumeWarning) this.notice(this.resumeWarning, true);
    this.pinToBottom();
  }

  /**
   * Replays transcript lines through the live handlers; returns the last user or assistant message.
   * `slices`: give the event loop back now and then (not for the earlier part, which swaps state
   * that live messages must not see).
   */
  async replayLines(lines, slices = true) {
    let last = null;
    let sliceStart = performance.now();
    for (const line of lines) {
      try {
        const m = JSON.parse(line);
        this.handle(m, true);
        if (m.type === 'user' || m.type === 'assistant') last = m;
      } catch { /* skip malformed line */ }
      if (slices && performance.now() - sliceStart > 12) {
        await new Promise(resolve => setTimeout(resolve, 0));
        sliceStart = performance.now();
        if (this.closing) return last;
      }
    }
    return last;
  }

  /**
   * A restored chat holds at most a transcript chunk, but a live one used to grow for as long as the session ran,
   * and a session left working all day (an orchestrator, say) kept every message on the page. At the end of a turn,
   * once the chat holds more than LIVE_ITEMS_MAX messages, the oldest whole turns give way to "Load earlier", which
   * reads them back from the transcript. It cuts at a prompt, so no turn is split and the transcript can be read
   * back up to that prompt's time; and only while you are at the bottom, so nothing moves under what you are reading.
   */
  trimLiveChat() {
    const m = this.msgs;
    if (this.replaying || m.childElementCount <= LIVE_ITEMS_MAX || !(this.stickToBottom || this.chatHidden)) return;
    const kids = m.children;
    // A prompt: yours, one via HQ, or one the deputy was given (a folded row).
    const isCut = el => (el.classList.contains('user') || el.classList.contains('deputy-row')) && Number(el.dataset.ts) > 0;
    const from = kids.length - LIVE_ITEMS_KEEP;
    let cut = null;
    for (let i = from; i < kids.length && !cut; i++) if (isCut(kids[i])) cut = kids[i];
    for (let i = from - 1; i > 0 && !cut; i--) if (isCut(kids[i])) cut = kids[i]; // one long turn: keep more, but still cut
    if (!cut) return;
    while (m.firstChild && m.firstChild !== cut) m.firstChild.remove();
    // The calls of the turns that went: nothing answers them now, and their entries held the removed messages.
    for (const [id, t] of this.tools) if (!this.openTools.has(id) && !t.item.isConnected) this.tools.delete(id);
    const until = Number(cut.dataset.ts);
    this.historyUntil = this.historyUntil ? Math.min(this.historyUntil, until) : until;
    this.historyStart = TRIMMED_HISTORY;
    m.prepend(this.earlierNote());
    this.scheduleScroll();
  }

  earlierNote() {
    const button = h('button', { class: 'btn', text: 'Load earlier' });
    const note = h('div', { class: 'item notice' }, 'Earlier messages of this session are not shown. ', button);
    button.addEventListener('click', async () => {
      button.disabled = true;
      await this.loadEarlier();
      note.remove();
      if (this.historyStart > 0) this.msgs.prepend(this.earlierNote());
    });
    return note;
  }

  /** Draws the part of the transcript before the one shown, above it, and keeps the view where it was. */
  async loadEarlier() {
    const read = before => invoke(TRANSCRIPT_COMMANDS[this.backend], { sessionId: this.sessionId, cwd: this.cwd, before });
    // A trimmed live chat reads back from the transcript's end, up to the first message it still shows.
    let chunk;
    try {
      chunk = await read(this.historyStart === TRIMMED_HISTORY ? null : this.historyStart);
    } catch (err) {
      this.notice(`Could not load earlier history: ${err}`, true);
      return;
    }
    let start = Number(chunk.start) || 0;
    // historyUntil: a hosted session's replay, or the trimmed chat, drew the lines from then on.
    const keep = all => (Array.isArray(all) ? all : []).filter(l => !this.historyUntil || !(lineTime(l) >= this.historyUntil));
    let lines = keep(chunk.lines);
    // Whole chunks can be newer than that (a long session since): page back to what precedes it.
    while (!lines.length && start > 0) {
      let earlier;
      try { earlier = await read(start); } catch { break; }
      const next = Number(earlier.start) || 0;
      if (next >= start) break;
      start = next;
      lines = keep(earlier.lines);
    }
    // Draw into a detached container (items append to this.msgs), then move the result to the top.
    const shown = this.msgs;
    const staging = h('div');
    const saved = { turnTexts: this.turnTexts, title: this.title, aiTitle: this.aiTitle, customTitle: this.customTitle,
      lastReply: this.lastReply, ctx: { ...this.ctx }, replaying: this.replaying };
    this.msgs = staging;
    this.turnTexts = [];
    this.replaying = true;
    this.replayingEarlier = true;
    try {
      // One synchronous pass, so no live message can arrive while this.msgs points at the staging area.
      for (const line of lines) {
        try { this.handle(JSON.parse(line), true); } catch { /* skip malformed line */ }
      }
      this.closeTurn(true);
    } finally {
      this.replaying = saved.replaying;
      this.replayingEarlier = false;
      this.msgs = shown;
      this.turnTexts = saved.turnTexts;
      this.lastReply = saved.lastReply;
      this.ctx = saved.ctx; // the older messages' usage says nothing about the context now
      Object.assign(this, { title: saved.title, aiTitle: saved.aiTitle, customTitle: saved.customTitle });
    }
    const before = shown.scrollHeight;
    shown.prepend(...staging.childNodes);
    shown.scrollTop += shown.scrollHeight - before;
    this.historyStart = start;
  }

  // ---------- folder missing ----------

  applyMissing() {
    this.el.classList.toggle('missing', this.missing);
    this.missingBar.classList.toggle('hidden', !this.missing);
    this.missingBar.querySelector('.missing-text').textContent = `Folder missing: ${this.cwd}`;
    this.input.disabled = this.missing;
    this.stateEl.textContent = stateOf(this)[1];
  }

  /** Points a cell whose folder is gone at a folder that exists, and brings its history back. */
  async locateFolder() {
    const path = await invoke('pick_folder').catch(() => null);
    if (!path) return;
    this.cwd = path;
    this.colorCwd = null;
    this.color = projectColor(path);
    this.el.style.setProperty('--proj', this.color);
    for (const name of this.el.querySelectorAll('.proj-name, .cell-project .sweep-name')) name.textContent = baseName(path) || path;
    this.el.querySelector('.cell-path').textContent = path;
    this.missing = false;
    this.applyMissing();
    this.renderTitle();
    this.renderCodeButton();
    placeCell(this);
    layout();
    rememberFolder(path);
    saveState();
    this.notice(`Folder set to ${path}. If Claude cannot resume the session from this folder, copy the project's session files across or start a new session.`);
    focusCell(this, true);
  }

  // ---------- context window ----------

  /** The last request's size is what the next one starts with: input plus both cache counters. */
  noteUsage(m) {
    const msg = m.message || {};
    const u = msg.usage;
    if (!u || m.parent_tool_use_id || msg.model === '<synthetic>') return;
    const tokens = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
    if (!tokens) return;
    this.ctx.tokens = tokens;
    this.ctx.stale = false;
    const switched = !!(msg.model && this.ctx.model && msg.model !== this.ctx.model);
    if (msg.model) this.ctx.model = msg.model;
    this.noteCache(m, u);
    if (this.replaying) return;
    this.renderContext();
    // The ring moves with every request from its usage alone. The details are read while the popup is open,
    // once so the ring knows the window and the auto-compact point, and again when the model changes them.
    if (ctxPopCell === this || !this.ctx.info || switched) this.scheduleContextRefresh();
  }

  // ---------- prompt cache age ----------

  /**
   * Any request that reads or writes the prompt cache restarts its lifetime. The lifetime is the one
   * the request wrote with (1 hour or 5 minutes); a request that only read keeps the last one known.
   * A replayed message carries its transcript timestamp, so a resumed session shows its real age.
   */
  noteCache(m, u) {
    if (this.backend !== 'claude' || !(u.cache_read_input_tokens || u.cache_creation_input_tokens)) return;
    const at = this.replaying ? Date.parse(m.timestamp) : Date.now();
    if (!Number.isFinite(at) || (this.cache && at < this.cache.at)) return;
    const made = u.cache_creation || {};
    const ttl = made.ephemeral_1h_input_tokens > 0 ? CACHE_TTL_LONG_MS
      : made.ephemeral_5m_input_tokens > 0 ? CACHE_TTL_SHORT_MS
        : this.cache ? this.cache.ttl
          : this.procOnApi || this.apiSource === 'ANTHROPIC_API_KEY' ? CACHE_TTL_SHORT_MS : CACHE_TTL_LONG_MS;
    this.cache = { at, ttl, onApi: this.replaying ? null : this.procOnApi };
    this.renderCache();
  }

  dropCache() {
    this.cache = null;
    this.renderCache();
  }

  renderCache() {
    const c = this.cache;
    this.cacheEl.classList.toggle('hidden', !c);
    if (!c) return;
    const age = Math.max(0, Date.now() - c.at);
    const left = c.ttl - age;
    this.cacheEl.classList.toggle('cold', left <= 0);
    this.cacheEl.classList.toggle('cooling', left > 0 && left < c.ttl / 5);
    this.cacheEl.querySelector('.cache-text').textContent = left > 0 ? formatAge(age) : 'cold';
    const size = this.ctx.tokens ? ` (about ${formatTokens(this.ctx.tokens)} tokens)` : '';
    this.cacheEl.title = `Prompt cache: last used ${formatAge(age)} ago, kept for ${formatAge(c.ttl)} after each use.
`
      + (left > 0
        ? `Expires in ${formatAge(left)}. Until then the next message re-reads the conversation from the cache, cheaply.`
        : `Expired: the next message writes the conversation${size} to the cache again, at full price.`);
  }

  /** A result carries the window size per model (its token counts are cumulative, so only `contextWindow` is read) and the cost. */
  noteResult(m) {
    const win = pickContextWindow(m.modelUsage, this.ctx.model || this.resolvedModel);
    if (win) this.ctx.window = win;
    const total = Number(m.total_cost_usd);
    if (Number.isFinite(total)) {
      if (total > this.cost.procUsd) {
        this.cost.usd += total - this.cost.procUsd;
        if (this.procOnApi || this.apiSource === 'ANTHROPIC_API_KEY') {
          this.cost.apiUsd += total - this.cost.procUsd;
          this.renderApi();
        }
      }
      this.cost.procUsd = Math.max(total, this.cost.procUsd);
    }
    let tokens = 0;
    for (const u of Object.values(m.modelUsage && typeof m.modelUsage === 'object' ? m.modelUsage : {})) {
      tokens += (u.inputTokens || 0) + (u.outputTokens || 0) + (u.cacheReadInputTokens || 0) + (u.cacheCreationInputTokens || 0);
    }
    if (tokens > this.cost.procTokens) this.cost.tokens += tokens - this.cost.procTokens;
    this.cost.procTokens = Math.max(tokens, this.cost.procTokens);
    this.renderContext();
    // Not read at every turn's end: that asked every session for the whole breakdown after every turn. A hover
    // reads it (refreshContext), and the ring needs only the window and the auto-compact point, read once.
    if (!this.replaying && !this.ctx.info) this.scheduleContextRefresh();
  }

  renderMeta() {
    const parts = [this.lastDuration, this.cost.usd > 0 ? formatCost(this.cost.usd) : ''].filter(Boolean);
    if (this.metaEl.textContent === 'Updating Claude Code…') return;
    this.metaEl.textContent = parts.join(' · ');
    this.metaEl.title = this.cost.usd > 0 ? `Last turn${this.lastDuration ? `: ${this.lastDuration}` : ''}\nCost reported by Claude Code in this HQ run: ${formatCost(this.cost.usd)}` : '';
  }

  /** The ring: how close the context is to the auto-compact point (or to the window's end when auto-compact is off). */
  renderContext() {
    const c = this.ctx;
    const known = c.tokens != null;
    this.ctxBtn.classList.toggle('hidden', !known && !this.compacting);
    if (!known && !this.compacting) return;
    const info = c.info;
    const max = (info && info.max) || c.window;
    const limit = (info && info.autoCompact && info.threshold) || max;
    const percent = known && limit ? Math.min(100, (c.tokens / limit) * 100) : 0;
    this.ctxBtn.style.setProperty('--ctx-pct', String(percent.toFixed(1)));
    this.ctxBtn.style.setProperty('--ctx-color', limit ? heatCss(percent) : 'var(--fg-faint)');
    this.ctxBtn.querySelector('.ctx-text').textContent = !known ? '' : max ? `${Math.round((c.tokens / max) * 100)}%` : formatTokens(c.tokens);
    this.ctxBtn.classList.toggle('compacting', this.compacting);
    const blocked = this.status === 'running' && !this.compacting;
    this.ctxBtn.classList.toggle('blocked', blocked);
    this.ctxBtn.setAttribute('aria-disabled', String(blocked || this.compacting));
    this.ctxBtn.title = this.compacting ? 'Compacting…' : blocked ? 'Wait for the turn to finish' : '';
    if (ctxPopCell === this) renderContextPop();
  }

  /**
   * Asks Claude for the breakdown. The reply is large, so it is asked for on hover, once for the ring (its window
   * and auto-compact point), when the model changes and, while the popup is open, as the context grows. An answer is kept for 30 seconds while the context's size
   * stays the same.
   */
  async refreshContext(force) {
    const c = this.ctx;
    if (this.proc == null) return null;
    if (c.loading) return c.loading;
    if (!force && c.info && c.infoTokens === c.tokens && Date.now() - c.infoAt < CONTEXT_INFO_TTL_MS) return null;
    c.loading = (async () => {
      const reply = await withTimeout(this.control({ subtype: 'get_context_usage', detail: 'summary' }), 15000);
      const r = reply && reply.subtype === 'success' && reply.response;
      if (r) {
        c.info = sanitizeContext(r);
        c.infoAt = Date.now();
        if (c.stale && c.info.total != null) { c.tokens = c.info.total; c.stale = false; }
        if (c.info.max) c.window = c.info.max;
        c.infoTokens = c.tokens;
        c.failed = false;
      } else {
        c.failed = true; // no answer (an agent without the request, say): only a hover asks again
      }
    })().catch(() => {}).finally(() => {
      c.loading = null;
      this.renderContext();
    });
    this.renderContext();
    return c.loading;
  }

  /** Reads the breakdown again soon, but no more than once every few seconds however fast the context changes. */
  scheduleContextRefresh() {
    const c = this.ctx;
    if (this.proc == null || c.timer || (c.failed && ctxPopCell !== this)) return;
    const wait = Math.max(0, c.infoAt + CONTEXT_INFO_MIN_MS - Date.now());
    c.timer = setTimeout(() => {
      c.timer = 0;
      this.refreshContext(false);
    }, wait);
  }

  /** `/compact` is a local command, so it goes in as a prompt (a plain string). The CLI has no compact control request. */
  async compact(askInstructions) {
    if (this.missing || this.compacting || this.status === 'running') return;
    if (askInstructions) {
      openMenu(this.ctxBtn, this, menuEl => this.buildCompactMenu(menuEl));
      return;
    }
    await this.runCompact('');
  }

  async runCompact(instructions) {
    if (this.historyLoading) await this.historyLoading;
    if (this.status === 'running' || this.compacting) return;
    if (this.apiSwitchDue()) await this.syncApi();
    this.setCompacting(true); // the line over the prompt box says so; its result brings the cell back to idle
    if (!(await this.ensureProcess())) { this.setCompacting(false); return; }
    if (instructions) this.notice(`Compacting with instructions: ${instructions}`);
    this.stickToBottom = true;
    this.write({ type: 'user', message: { role: 'user', content: instructions ? `/compact ${instructions}` : '/compact' }, parent_tool_use_id: null });
  }

  buildCompactMenu(menuEl) {
    const field = h('input', { type: 'text', placeholder: 'What to keep in the summary (optional)', spellcheck: 'false' });
    const go = () => { closeMenu(); this.runCompact(field.value.replace(/\s+/g, ' ').trim()); };
    field.addEventListener('keydown', e => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); go(); }
    });
    menuEl.append(h('div', { class: 'menu-title', text: 'Compact the conversation' }),
      h('div', { class: 'menu-note' }, field),
      h('button', { class: 'menu-item', onclick: go }, icon('fold'), h('span', { class: 'menu-main' }, h('span', { class: 'name', text: 'Compact' }))));
    setTimeout(() => field.focus(), 0);
  }

  /** status: 'compacting' while it runs; then compact_result 'success' or 'failed' (with compact_error). */
  onStatus(m) {
    if (m.status === 'compacting') {
      this.setCompacting(true);
    } else if (m.compact_result === 'failed') {
      this.setCompacting(false);
      const why = typeof m.compact_error === 'string' && m.compact_error ? m.compact_error : 'Compaction failed.';
      this.notice(why, !/not enough messages/i.test(why));
    } else if (m.status == null && m.compact_result) {
      this.setCompacting(false);
    }
  }

  onCompactBoundary(m) {
    const meta = m.compact_metadata || {};
    this.setCompacting(false);
    this.notice(meta.trigger === 'auto' ? 'Conversation compacted automatically' : 'Conversation compacted');
    this.ctx.info = null;
    this.ctx.infoAt = 0;
    const post = Number(meta.post_tokens);
    if (Number.isFinite(post) && post > 0) {
      this.ctx.tokens = post;
      this.ctx.stale = false;
      this.renderContext();
    } else {
      this.ctx.stale = true; // the last request's size no longer holds; ask
      this.refreshContext(true);
    }
  }

  setCompacting(on) {
    if (this.compacting === on) return;
    this.compacting = on;
    if (on && this.status !== 'running') this.setStatus('running');
    this.nextBusyWord();
    this.renderContext();
  }

  // ---------- Remote Control ----------

  /** The title Claude Code gives the claude.ai session. Sent only when the user chose it or Claude titled it: a name locks the title. */
  remoteName() {
    if (this.customTitle) return this.customTitle;
    if (this.aiTitle && this.title) return this.title;
    return null;
  }

  setRemoteState(state, detail = '') {
    this.remoteState = state;
    this.remoteDetail = detail;
    if (state === 'off') this.remoteUrl = null;
    this.renderRemote();
  }

  /** Turns Remote Control on once per process, without the user asking: a failure is shown once, not at every prompt. */
  autoEnableRemote() {
    if (this.remoteAsked || this.procOnApi) return;
    this.remoteAsked = true;
    this.enableRemote();
  }

  async enableRemote() {
    if (this.proc == null || this.backend !== 'claude' || app.remoteAvailable === false || this.remoteState === 'policy' || this.remoteState === 'connecting' || this.remoteState === 'on') return;
    this.remote = true;
    const seq = ++this.remoteSeq;
    this.setRemoteState('connecting');
    const request = { subtype: 'remote_control', enabled: true };
    const name = this.remoteName();
    if (name) request.name = name;
    if (this.bridgeSessionId) request.reattach_session_id = this.bridgeSessionId;
    let reply = await this.control(request);
    if (seq !== this.remoteSeq) return; // turned off meanwhile
    if (reply && reply.subtype === 'error' && request.reattach_session_id && /not found|no such|unknown|invalid|expired|archiv|ended|gone|exist/i.test(String(reply.error))) {
      this.bridgeSessionId = null; // the old remote session is gone: start a new one
      delete request.reattach_session_id;
      reply = await this.control(request);
      if (seq !== this.remoteSeq) return;
    }
    if (reply && reply.subtype === 'success') {
      const r = reply.response || {};
      this.remoteUrl = r.session_url || r.connect_url || null;
      if (r.bridge_session_id) this.bridgeSessionId = r.bridge_session_id;
      if (this.remoteState === 'connecting') this.setRemoteState('on');
      saveState();
    } else if (reply) {
      const why = reply.error || 'rejected by Claude';
      this.setRemoteState('failed', why);
      this.notice(`Remote Control could not start: ${why}`, true);
    } else {
      this.setRemoteState('off'); // the process ended first
    }
  }

  async setRemote(on) {
    this.remote = on;
    saveState();
    if (on) {
      if (this.proc != null) await this.enableRemote();
      else this.renderRemote(); // starts with Claude
      return;
    }
    this.remoteSeq++; // drops an enable that is still waiting for its reply
    const wasOn = this.remoteState !== 'off';
    this.bridgeSessionId = null;
    this.setRemoteState('off');
    saveState();
    if (this.proc != null && wasOn) await this.control({ subtype: 'remote_control', enabled: false });
  }

  /** system/bridge_state: connected and ready mean the session can be reached from claude.ai; failed carries the cause. */
  onBridgeState(m) {
    const detail = [m.detail, m.failure_kind ? `(${m.failure_kind})` : ''].filter(Boolean).join(' ');
    if (this.remote === false && m.state !== 'policy_disabled') return; // a late event from before the user turned it off
    if (m.state === 'connected' || m.state === 'ready') {
      this.setRemoteState('on');
    } else if (m.state === 'failed') {
      this.setRemoteState('failed', detail || 'The connection failed.');
    } else if (m.state === 'policy_disabled') {
      this.setRemoteState('policy', detail || 'Remote Control is turned off by your organization.');
      this.notice(`Remote Control is not available: ${this.remoteDetail}`, true);
    }
  }

  /** Remote Control has no button of its own any more: its state shows in the session menu, if that is open. */
  renderRemote() {
    if (menuState.cell === this && menuState.anchor) refreshMenu();
  }

  /** Whether the session menu offers Remote Control here. */
  remoteOffered() {
    return this.backend === 'claude' && app.remoteAvailable !== false && this.remoteState !== 'policy';
  }

  /** Remote Control in the session menu: a toggle for this session, then its link while it is on. */
  buildRemoteMenu(menuEl) {
    const item = (name, desc, run, ico) => h('button', { class: 'menu-item', onclick: () => { closeMenu(); run(); } },
      icon(ico), h('span', { class: 'menu-main' }, h('span', { class: 'name', text: name }), desc ? h('span', { class: 'desc', text: desc }) : null));
    const on = !!this.remote;
    const state = this.remoteState === 'on' ? 'Connected' : this.remoteState === 'connecting' ? 'Connecting…'
      : this.remoteState === 'failed' ? 'Failed' : on && this.proc == null ? 'Turns on when Claude starts' : on ? '' : 'Off';
    menuEl.append(h('button', {
      class: `menu-item${on ? ' checked' : ''}`,
      title: 'Continue this session from claude.ai/code or the Claude app. Settings > Remote Control sets it for every session.',
      onclick: () => {
        closeMenu();
        this.remoteOwn = !on !== !!app.remoteDefault; // back in line with Settings: it follows Settings again
        if (this.remoteState === 'failed') this.remoteState = 'off';
        this.setRemote(!on);
      },
    }, icon(on ? 'check' : 'blank'), h('span', { class: 'menu-main' }, h('span', { class: 'name', text: 'Remote Control' }),
      h('span', { class: `desc${this.remoteState === 'failed' ? ' error' : ''}`, text: this.remoteState === 'failed' ? `${state}: ${this.remoteDetail || 'the connection failed'}` : [state, this.remoteOwn || on !== !!app.remoteDefault ? 'set here' : 'from Settings'].filter(Boolean).join(' · ') }))));
    if (this.remoteState === 'on' && this.remoteUrl) {
      menuEl.append(item('Open on claude.ai', this.remoteUrl, () => invoke('open_url', { url: this.remoteUrl }).catch(err => this.notice(String(err), true)), 'link-external'));
      menuEl.append(item('Copy link', '', () => copyText(this.remoteUrl), 'copy'));
    } else if (on && this.proc == null && this.remoteState !== 'failed') {
      menuEl.append(item('Start Claude now', 'Remote Control connects once it runs', () => this.ensureProcess(), 'play'));
    }
  }

  // ---------- handoff ----------

  /**
   * Asks Claude, beside the conversation, for a Markdown handoff another session can continue
   * from, then asks where to save it (HANDOFF.md in the session's folder by default). A side
   * question adds no turn to the session.
   */
  async writeHandoff() {
    if (this.missing || this.handoffBusy) return;
    if (!this.sessionId && !this.promptWritten) {
      this.notice(`Nothing to hand off yet: send ${this.agent} a message first.`);
      return;
    }
    this.setHandoffBusy(true);
    const epoch = this.epoch;
    try {
      if (this.apiSwitchDue() && this.status !== 'running') await this.syncApi();
      if (this.proc == null && !(await this.ensureProcess())) return;
      const reply = await this.control({ subtype: 'side_question', question: HANDOFF_QUESTION });
      if (this.epoch !== epoch || this.closing) return; // /clear started the cell over meanwhile
      const r = reply && reply.subtype === 'success' && reply.response;
      const text = r && typeof r.response === 'string' ? r.response.trim() : '';
      if (!text) {
        this.notice(`Could not write the handoff: ${reply && reply.subtype === 'error' ? reply.error || `rejected by ${this.agent}` : `${this.agent} gave no answer.`}`, true);
        return;
      }
      const path = await invoke('save_text_file', { defaultName: 'HANDOFF.md', text: `${text}\n`, directory: this.cwd });
      if (path) this.notice(`Handoff saved to ${path}`);
    } catch (err) {
      this.notice(`Could not save the handoff: ${err}`, true);
    } finally {
      this.setHandoffBusy(false);
    }
  }

  /** The header's AFK button: lit while this session is AFK, struck through when it never is. */
  renderAfk() {
    const isDeputy = !!app.deputy && app.deputy === this.hqId;
    this.el.classList.toggle('is-deputy', isDeputy);
    if (isDeputy && !this.deputyBadge) {
      // A button: it switches the cell between the deputy's live view and its chat (deputy.js).
      this.deputyBadge = h('button', { class: 'deputy-badge', type: 'button', text: 'Deputy', title: 'Your deputy',
        onclick: e => { e.stopPropagation(); deputyToggleChat(this); } });
      this.deputyBadge.addEventListener('dblclick', e => e.stopPropagation()); // not the header's maximize
      this.titleEl.after(this.deputyBadge);
    } else if (!isDeputy && this.deputyBadge) {
      this.deputyBadge.remove();
      this.deputyBadge = null;
    }
    if (isDeputy || this.el.classList.contains('dv-on')) deputyViewSync();
    const until = afkUntil(this);
    this.afkBtn.classList.toggle('on', until > 0);
    this.afkBtn.classList.toggle('never', this.afk === false);
    this.afkBtn.title = this.afk === false ? 'AFK: never for this session'
      : until ? `AFK ${until === Infinity ? 'until you are back' : `until ${afkClock(until)}`}${this.afk ? '' : ' (all of HQ)'}`
        : 'AFK for this session';
  }

  setHandoffBusy(on) {
    this.handoffBusy = on;
    this.handoffBtn.disabled = on;
    this.handoffBtn.querySelector('.codicon').className = `codicon codicon-${on ? 'loading codicon-modifier-spin' : 'note'}`;
  }
}

function choice(key, label, desc, run) {
  const b = h('button', { class: 'choice', onclick: run },
    h('span', { class: 'key', text: key }),
    h('span', null, h('span', { text: label }), desc ? h('div', { class: 'desc', text: desc }) : null));
  b.run = run;
  return b;
}

function suggestionLabel(suggestions) {
  for (const s of suggestions) {
    if (s.type === 'addDirectories') return `Yes, and allow access to ${(s.directories || []).join(', ')}`;
    if (s.type === 'addRules' && Array.isArray(s.rules)) {
      const rules = s.rules.map(r => (r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName)).join(', ');
      const where = s.destination === 'session' ? ' this session' : s.destination === 'localSettings' ? ' in this project' : '';
      return `Yes, and don't ask again for ${rules}${where}`;
    }
  }
  return "Yes, and don't ask again";
}

/** The limit card's API button: it switches the session, or opens Settings while no key is saved. */
function labelLimitApi(btn) {
  btn.textContent = app.apiKeyHint ? 'Continue on API credits' : 'Use API credits…';
  btn.title = app.apiKeyHint ? `From your next message, this session runs on your API key (${app.apiKeyHint}) until your plan's usage is back` : 'Save a Claude Console API key in Settings first';
}

// Claude Code's synthetic reply when the plan's usage is out: "You've hit your session limit · resets 9:50pm (...)".
const LIMIT_TEXT = /\bhit your (?:\w+ )?limit\b|\busage limit reached\b/i;
/** A Hermes error that a new process on the same session can fix: Revive is offered beside it. */
const HERMES_BROKEN = /gateway|could not start the session|could not reconnect|internal error|connection (?:lost|closed|reset)|broken pipe/i;

/** The text of a usage-limit message, or null. Newer CLIs tag it with error 'rate_limit'; older ones only by its words. */
function usageLimitText(m) {
  const msg = m.message || {};
  const text = (Array.isArray(msg.content) ? msg.content : []).filter(b => b && b.type === 'text' && b.text).map(b => b.text).join('\n').trim();
  if (!text) return null;
  if (m.error === 'rate_limit') return text;
  return (msg.model === '<synthetic>' || m.isApiErrorMessage) && LIMIT_TEXT.test(text) ? text : null;
}

function autoGrow(ta) {
  ta.style.height = 'auto';
  if (!ta.scrollHeight) return; // not laid out yet (a detached or collapsed cell): keep the natural height
  ta.style.height = Math.min(ta.scrollHeight, 200) + 'px';
}

function onLinkClick(e) {
  const a = e.target.closest('a');
  if (!a) return;
  e.preventDefault();
  if (a.dataset.external) invoke('open_url', { url: a.getAttribute('href') }).catch(() => {});
}

/** The copy button on a code block copies the code, without the button's own label. */
function onCodeCopyClick(e) {
  const btn = e.target.closest('.code-copy');
  if (!btn) return;
  const code = btn.closest('.code-block')?.querySelector('code');
  if (!code) return;
  copyText(code.textContent);
  btn.classList.add('done');
  btn.querySelector('.codicon').className = 'codicon codicon-check';
  clearTimeout(btn._timer);
  btn._timer = setTimeout(() => {
    btn.classList.remove('done');
    btn.querySelector('.codicon').className = 'codicon codicon-copy';
  }, 1500);
}

/** A code block's Preview (Markdown shown rendered, click again for the source) and Run buttons. */
function onCodeActionClick(e, cell) {
  const btn = e.target.closest('.code-preview, .code-run');
  if (!btn) return;
  const block = btn.closest('.code-block');
  const code = block && block.querySelector('pre code');
  if (!code) return;
  if (btn.classList.contains('code-preview')) {
    const on = !block.classList.contains('previewing');
    let view = block.querySelector(':scope > .code-preview-body');
    if (on && !view) {
      view = h('div', { class: 'md code-preview-body' });
      renderMarkdown(view, code.textContent);
      block.append(view);
    }
    block.classList.toggle('previewing', on);
    btn.classList.toggle('on', on);
    btn.title = on ? 'Show the Markdown source' : 'Preview the Markdown';
    return;
  }
  // A block still streaming in may be cut short mid-command, so it cannot run until it is finished.
  if (block.closest('.streaming')) {
    cell.notice('That command is still being written; run it once the reply has finished.', true);
    return;
  }
  const command = shellCommand(code.textContent, block.dataset.lang);
  if (!command) return;
  // Invisible or direction-changing characters can make a command run differently from how it reads.
  if (/[\u00AD\u061C\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(command)) {
    cell.notice('Not run: the command contains invisible or text-direction characters. Copy it and check it instead.', true);
    return;
  }
  invoke('run_in_terminal', { path: cell.cwd, command, shell: /^(cmd|bat|batch)$/.test(block.dataset.lang) ? 'cmd' : 'powershell', lang: IS_MAC ? macShell(block.dataset.lang) : null })
    .catch(err => cell.notice(`Could not open a terminal: ${err}`, true));
}

/**
 * The command a shell block runs. `console` blocks mix prompts with output, so only their prompt
 * lines are kept; elsewhere a leading `$ ` or `PS> ` prompt is dropped. A bare `> ` counts as a
 * prompt only in console blocks, since elsewhere it can be a redirect or a continuation.
 */
function shellCommand(text, lang) {
  const console = lang === 'console' || lang === 'terminal';
  const PROMPT = console ? /^\s*(?:\$|>|PS(?: [^>]*)?>)\s+/ : /^\s*(?:\$|PS(?: [^>]*)?>)\s+/;
  let lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  if (console && lines.some(l => PROMPT.test(l))) lines = lines.filter(l => PROMPT.test(l));
  return lines.map(l => l.replace(PROMPT, '')).join('\n').trim();
}

// ---------- auto-copy: selected chat text goes to the clipboard, as in a terminal ----------

let autoCopyTip = null;
function autoCopySelection(e, area) {
  if (!app.settings.autoCopy || e.button !== 0) return;
  if (e.target.closest('textarea, input, select, button')) return;
  const sel = area.ownerDocument.getSelection();
  const text = sel ? sel.toString() : '';
  if (!text.trim() || !area.contains(sel.anchorNode) || !area.contains(sel.focusNode)) return;
  copyText(text, selectionHtml(sel), area.ownerDocument);
  if (!autoCopyTip) autoCopyTip = h('div', { class: 'copy-tip', text: 'Copied' });
  floatNear(autoCopyTip, area); // in the window the chat is in
  autoCopyTip.style.left = `${e.clientX + 12}px`;
  autoCopyTip.style.top = `${e.clientY - 26}px`;
  autoCopyTip.classList.remove('show');
  void autoCopyTip.offsetWidth; // restarts the fade
  autoCopyTip.classList.add('show');
}

// ---------- image viewer: a sent or attached image, full size ----------

const lightbox = $('#lightbox');
const lightboxImg = lightbox.querySelector('img');

/** Opens an image from the chat or the composer full size. Restored images that were not loaded have no source to show. */
function onImageClick(e) {
  const img = e.target.closest('.bubble-images .thumb, .shared-image .thumb, .attachment img');
  if (!img || !/^(data|blob):/i.test(img.currentSrc || img.src || '')) return;
  lightboxImg.src = img.currentSrc || img.src;
  floatNear(lightbox, img);
  lightbox.classList.remove('hidden');
}

function closeLightbox() {
  lightbox.classList.add('hidden');
  lightboxImg.removeAttribute('src');
}

lightbox.addEventListener('click', closeLightbox);
onEveryDoc('keydown', e => {
  if (e.key === 'Escape' && !lightbox.classList.contains('hidden')) {
    e.preventDefault();
    e.stopImmediatePropagation(); // not an interrupt for Claude
    closeLightbox();
  }
}, true);

// The only models HQ offers; the aliases resolve to the current 5.x releases. Anything else the
// session reports (dated or older model ids, opusplan, [1m] variants) is hidden.
const ALLOWED_MODELS = ['default', 'fable', 'opus', 'sonnet', 'haiku'];

function modelList() {
  const list = app.models.filter(m => ALLOWED_MODELS.includes(m.value));
  return list.length ? list : FALLBACK_MODELS;
}

/** Keeps only the fields HQ shows, so nothing unexpected is written to board.json. */
function sanitizeModels(models) {
  return (models || []).filter(m => m && typeof m.value === 'string').map(m => ({
    value: m.value,
    displayName: typeof m.displayName === 'string' ? m.displayName : m.value,
    description: typeof m.description === 'string' ? m.description : '',
    resolvedModel: typeof m.resolvedModel === 'string' ? m.resolvedModel : null,
    supportsEffort: !!m.supportsEffort,
    supportedEffortLevels: Array.isArray(m.supportedEffortLevels) ? m.supportedEffortLevels.filter(l => typeof l === 'string') : [],
  }));
}

/** Keeps the saved model and effort only when they are strings. */
function sanitizeDefaults(d) {
  const out = {};
  for (const key of ['model', 'effort']) {
    if (d && typeof d[key] === 'string' && d[key]) out[key] = d[key];
  }
  return out;
}

/** Which of a question's options an answer ("label, label, typed text") picked, and any typed text left over. */
function splitAnswer(answer, options) {
  let rest = `, ${answer}, `;
  const chosen = new Set();
  const labels = options.map(o => o.label).filter(l => typeof l === 'string' && l).sort((a, b) => b.length - a.length);
  for (const label of labels) {
    if (rest.includes(`, ${label}, `)) {
      chosen.add(label);
      rest = rest.replace(`, ${label}, `, ', ');
    }
  }
  return { chosen, other: rest.replace(/^(, )+|(, )+$/g, '').trim() };
}

/** Reads `"question"="answer"` pairs from the tool's text result, for transcripts without a structured one. */
function parseAnswers(text) {
  const answers = {};
  for (const [, q, a] of String(text).matchAll(/"((?:[^"\\]|\\.)*)"="((?:[^"\\]|\\.)*)"/g)) answers[q] = a;
  return Object.keys(answers).length ? answers : null;
}

const BG_LABELS = { local_agent: 'Agent', local_bash: 'Shell', local_monitor: 'Monitor', monitor: 'Monitor' };
/** Waiting mode ends once a cell has stayed idle this long (a background task's notification can start a new turn). */
const WAIT_SETTLE_MS = 4000;
const WAIT_OPEN_TASKS_MS = 5 * 60 * 1000; // how long an idle cell with open tasks stays busy before it says Done
/** Trails a prompt asked to keep a task list; the chat hides it, live and on resume. */
// The composer's task-list toggle is gone; these wordings stay so older transcripts' hints are still told apart.
const TASK_HINT = '(HQ: track this work with TaskCreate/TaskUpdate so the user can follow progress.)';
/** Sent to a session that was working when an update restarted HQ, which stopped its turn and its background tasks. */
const RESUME_PROMPT = 'HQ restarted to install an update while you were working. That stopped your last turn, including any '
  + 'command still running and any background tasks or agents. Carry on from where you left off: check what finished, '
  + 'rerun what was cut short, and restart any background task you still need.';
/** When a transcript line was written (ms), or NaN. */
// A live chat past this many messages drops its oldest turns at the end of a turn, down to about LIVE_ITEMS_KEEP
// (Cell.trimLiveChat). A full transcript chunk restores to about a thousand, so a restored chat starts below it.
const LIVE_ITEMS_MAX = 1200;
const LIVE_ITEMS_KEEP = 800;
// historyStart after a trim: "Load earlier" reads from the transcript's end, up to historyUntil.
const TRIMMED_HISTORY = -1;

function lineTime(line) {
  try { return Date.parse(JSON.parse(line).timestamp); } catch { return NaN; }
}
const RESUME_NOTICE = 'HQ restarted to install an update while this session was working, so it carried on by itself.';
/** Hermes' wording of TASK_HINT; hermes.rs (COMPOSER_TASK_HINT) cuts it out of replayed history. */
const HERMES_TASK_HINT = '(HQ: track this work with your todo tool so the user can follow progress.)';
const TASK_HINT_PREFIX = '(HQ: track this work';

// Sent as a side question (like /btw), so Claude answers beside the running turn without stopping it.
const HANDOFF_QUESTION = 'Write a handoff document for this session in Markdown, so that a fresh Claude session with none of '
  + 'this context can pick the work up. Reply with the document only, no preamble. Start with a "# Handoff: <topic>" heading, '
  + 'then these sections: Goal; Current state (what is done and verified, what is not); Key decisions and why; Files touched '
  + '(paths, one line each); Open problems and gotchas; Next steps (numbered, most important first). Be concrete: name files, '
  + 'commands, errors and IDs. Skip a section that has nothing in it.';
const STATUS_QUESTION = 'Progress check from the user\'s dashboard. Reply in exactly this form: a first line "Progress: N%" '
  + 'with your rough estimate of how much of the current request is done, then at most three short sentences on what '
  + 'you are doing now and what is left. If nothing is in progress, say so.';

/** 45s, 3m 12s, 1h 04m. */
function formatDuration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(s / 3600)}h ${String(Math.floor(s / 60) % 60).padStart(2, '0')}m`;
}

function sanitizeTasks(tasks) {
  return (Array.isArray(tasks) ? tasks : []).filter(t => t && t.task_id).map(t => ({
    id: String(t.task_id),
    type: typeof t.task_type === 'string' ? t.task_type : '',
    description: firstLine(t.description || '', 120),
  }));
}

/**
 * Keeps only names and states from mcp_status. Server configs can hold tokens in headers,
 * env or args, so they are never kept, shown or saved.
 */
function sanitizeMcp(servers) {
  return (servers || []).filter(s => s && typeof s.name === 'string').map(s => ({
    name: s.name,
    status: typeof s.status === 'string' ? s.status : 'unknown',
    scope: typeof s.scope === 'string' ? s.scope : '',
    source: typeof s.source === 'string' ? s.source : '',
    tools: Array.isArray(s.tools) ? s.tools.length : 0,
    error: typeof s.error === 'string' ? firstLine(s.error, 200) : null,
  }));
}

// ======================================================================================
// Context indicator, slash commands, notifications, small helpers
// ======================================================================================

const CONTEXT_INFO_TTL_MS = 30 * 1000;
const CONTEXT_INFO_MIN_MS = 5 * 1000; // the shortest gap between two reads that nobody hovered for
const ctxPop = $('#context-pop');
let ctxPopCell = null;
let ctxHideTimer = null;
let ctxAskTimer = null;

/** 120k, 1M, 22.4k. */
function formatTokens(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1e4) return `${Math.round(n / 1e3)}k`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1).replace(/\.0$/, '')}k`;
  return String(Math.round(n));
}

function formatCost(usd) {
  return usd < 0.01 ? '<$0.01' : `$${usd.toFixed(2)}`;
}

/**
 * The window size of the model that answered. `modelUsage` can list several models (title and side
 * calls use small ones), so the entry is matched by name rather than taken first.
 */
function pickContextWindow(modelUsage, model) {
  if (!modelUsage || typeof modelUsage !== 'object') return null;
  const entries = Object.entries(modelUsage).filter(([, u]) => u && Number.isFinite(u.contextWindow) && u.contextWindow > 0);
  if (!entries.length) return null;
  const bare = name => String(name).replace(/\[[^\]]*\]$/, '');
  const m = model ? bare(model) : '';
  const hit = m && (entries.find(([k]) => k === model) || entries.find(([k]) => bare(k) === m) || entries.find(([k]) => bare(k).startsWith(m) || m.startsWith(bare(k))));
  if (hit) return hit[1].contextWindow;
  return entries.length === 1 ? entries[0][1].contextWindow : null;
}

// get_context_usage names its colors after Claude Code's theme, so they are mapped to HQ's own.
const CONTEXT_COLORS = { claude: 'var(--claude)', warning: 'var(--waiting)', permission: '#93d0d8', inactive: 'var(--fg-faint)', promptborder: '#c3a6e8',
  cyan: '#8fd3c7', green: '#a8dba0', purple: '#b6a8f0', blue: '#8ab4f8', red: '#f0a6a0', orange: '#f5b78e', yellow: '#e6d38f', pink: '#f2a7c3' };

/** Keeps the numbers and the used categories of a get_context_usage reply; the rest of the 87 KB is dropped. */
function sanitizeContext(r) {
  const num = v => (Number.isFinite(v) ? v : null);
  return {
    total: num(r.totalTokens),
    max: num(r.maxTokens),
    percentage: num(r.percentage),
    threshold: num(r.autoCompactThreshold),
    autoCompact: r.isAutoCompactEnabled !== false,
    model: typeof r.model === 'string' ? r.model : '',
    // Largest share of the context first.
    categories: (Array.isArray(r.categories) ? r.categories : []).filter(c => c && c.kind === 'used' && Number.isFinite(c.tokens) && c.tokens > 0)
      .map(c => ({ name: String(c.name || ''), tokens: c.tokens, color: CONTEXT_COLORS[String(c.color || '').split('_')[0].toLowerCase()] || 'var(--fg-muted)' }))
      .sort((a, b) => b.tokens - a.tokens),
  };
}

/** A row's share of the window: whole percents, with one decimal below 1% so small rows do not all read 0%. */
function shareText(tokens, max) {
  const p = (tokens / max) * 100;
  return p >= 1 || p === 0 ? String(Math.round(p)) : p.toFixed(1);
}

function renderContextPop() {
  const cell = ctxPopCell;
  if (!cell || ctxPop.classList.contains('hidden')) return;
  const c = cell.ctx;
  const info = c.info;
  const max = (info && info.max) || c.window;
  const parts = [h('div', { class: 'usage-head' }, h('span', { text: 'Context window' }), info && info.model ? h('span', { class: 'usage-plan', text: info.model }) : null)];
  if (c.tokens != null) {
    const percent = max ? Math.round((c.tokens / max) * 100) : null;
    parts.push(h('div', { class: 'ctx-line' }, h('span', { text: max ? `${formatTokens(c.tokens)} / ${formatTokens(max)} tokens` : `${formatTokens(c.tokens)} tokens` }),
      percent != null ? h('span', { class: 'usage-pct', text: `${percent}%` }) : null));
  }
  if (info) {
    // Hermes reports no threshold, so say nothing rather than a false "off".
    if (info.threshold > 0 || !info.autoCompact) parts.push(h('div', { class: 'ctx-line muted' }, h('span', { text: info.autoCompact ? `Auto-compact at ${formatTokens(info.threshold)}` : 'Auto-compact off' })));
    if (info.categories.length) {
      parts.push(h('div', { class: 'ctx-sep' }));
      // Its own class names: the page's `.swatch` and `.tokens` (the colour menu, the token usage dialog) would size these.
      for (const cat of info.categories) {
        parts.push(h('div', { class: 'ctx-cat' }, h('span', { class: 'ctx-swatch', style: `background:${cat.color}` }), h('span', { class: 'ctx-name', text: cat.name }),
          h('span', { class: 'ctx-tokens', text: formatTokens(cat.tokens) }), max ? h('span', { class: 'ctx-share', text: `${shareText(cat.tokens, max)}%` }) : null));
      }
    }
  } else if (cell.proc != null) {
    parts.push(h('div', { class: 'ctx-hint', text: c.loading ? 'Loading details…' : 'Details load while Claude is running.' }));
  } else {
    parts.push(h('div', { class: 'ctx-hint', text: 'Details are available while Claude is running.' }));
  }
  if (cell.cost.usd > 0) parts.push(h('div', { class: 'ctx-line muted' }, h('span', { text: 'Cost this run' }), h('span', { text: formatCost(cell.cost.usd) })));
  parts.push(h('div', { class: 'ctx-sep' }));
  parts.push(h('div', { class: 'ctx-hint', text: cell.compacting ? 'Compacting…' : cell.status === 'running' ? 'Wait for the turn to finish' : 'Click to compact · Shift+click to add instructions' }));
  ctxPop.replaceChildren(...parts);
  const view = floatNear(ctxPop, cell.ctxBtn);
  const r = cell.ctxBtn.getBoundingClientRect();
  let top = r.top - ctxPop.offsetHeight - 6;
  if (top < 8) top = Math.min(r.bottom + 6, view.innerHeight - ctxPop.offsetHeight - 8);
  ctxPop.style.top = `${top}px`;
  ctxPop.style.left = `${Math.max(8, Math.min(r.left, view.innerWidth - ctxPop.offsetWidth - 8))}px`;
}

function showContextPop(cell) {
  clearTimeout(ctxHideTimer);
  clearTimeout(ctxAskTimer);
  ctxPopCell = cell;
  ctxPop.classList.remove('hidden');
  renderContextPop();
  // Asked after a short hover, so passing over the button costs nothing; refreshContext keeps the answer for 30 s.
  ctxAskTimer = setTimeout(() => cell.refreshContext(false), 250);
}

function hideContextPop() {
  clearTimeout(ctxAskTimer);
  clearTimeout(ctxHideTimer);
  ctxHideTimer = setTimeout(() => { ctxPop.classList.add('hidden'); ctxPopCell = null; }, 150);
}

/** Whether a restored transcript stops in the middle of a turn: Claude's tool call or the user's prompt is the last line. */
function endsMidTurn(m) {
  const msg = m.message || {};
  const content = typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : msg.content || [];
  if (m.type === 'assistant') return content.some(b => b.type === 'tool_use' || b.type === 'server_tool_use');
  if (m.isMeta || m.isCompactSummary) return false;
  return content.some(b => b.type === 'tool_result' || b.type === 'image'
    || (b.type === 'text' && b.text && !b.text.startsWith('[Request interrupted') && !/^\s*<(command-|local-command-|system-reminder|task-notification|ide_)/.test(b.text)));
}

/** The selection as clean HTML for pasting into Teams, Outlook or Word: the tags carry the formatting
 *  (bold, lists, links, code), but HQ's classes, inline styles and buttons are dropped so the dark
 *  theme's colours do not come along. Empty when nothing is selected. */
function selectionHtml(sel) {
  if (!sel || !sel.rangeCount || sel.isCollapsed) return '';
  const box = document.createElement('div');
  for (let i = 0; i < sel.rangeCount; i++) box.append(sel.getRangeAt(i).cloneContents());
  return cleanHtml(box);
}

function cleanHtml(box) {
  box.querySelectorAll('button, svg, .codicon, .ln, .reply-actions, .msg-action, .copy-tip, script, style').forEach(n => n.remove());
  for (const a of box.querySelectorAll('a[href]')) if (!/^(https?:|mailto:)/i.test(a.getAttribute('href'))) a.removeAttribute('href');
  for (const n of box.querySelectorAll('*')) {
    for (const a of [...n.attributes]) if (!(a.name === 'href' && n.tagName === 'A') && a.name !== 'colspan' && a.name !== 'rowspan') n.removeAttribute(a.name);
  }
  return box.innerHTML.trim();
}

/** Puts text on the clipboard; with `html`, also a rich copy that Teams and Office paste with formatting.
 *  Copies through the window that has the focus (a pop-out's, when the copy came from one): the clipboard needs a focused page. */
async function copyText(text, html, doc = focusedDoc()) {
  const win = doc.defaultView || window, nav = win.navigator;
  try {
    if (html && win.ClipboardItem) {
      await nav.clipboard.write([new win.ClipboardItem({
        'text/plain': new Blob([text], { type: 'text/plain' }),
        'text/html': new Blob([html], { type: 'text/html' }),
      })]);
      return;
    }
    await nav.clipboard.writeText(text);
  } catch {
    const area = h('textarea', { style: 'position:fixed;opacity:0' });
    area.value = text;
    doc.body.append(area);
    area.select();
    doc.execCommand('copy');
    area.remove();
  }
}

function renderRemoteButtons() {
  for (const c of app.cells) c.renderRemote();
}

// ---------- OS notifications ----------

const notified = { cell: null, at: 0 };

function notify(cell, body) {
  const title = cell.displayTitle() || baseName(cell.cwd) || 'HQ';
  notified.cell = cell;
  notified.at = Date.now();
  invoke('plugin:notification|notify', { options: { title, body } }).catch(err => console.warn('notification failed', err));
}

/** A finished turn while HQ is not the active window: the taskbar flashes, and a notification names the session and its reply. */
function notifyTurnDone(cell, m) {
  if (!app.settings.notify || hqHasFocus()) return;
  const failed = m.is_error || m.subtype !== 'success';
  notify(cell, failed ? 'The turn stopped with an error.' : cell.lastReply || 'Finished.');
}

/**
 * A question or approval request: the cue sounds (even while HQ is in front, since the cell may be
 * out of sight), and in the background a notification says so. On macOS a permission or plan
 * notification has Approve and Deny buttons, which answer the card (`card.notifyAnswers`).
 */
function notifyWaiting(cell, req, requestId, card) {
  playCue();
  if (!app.settings.notify || hqHasFocus()) return;
  if (IS_MAC && card?.notifyAnswers) {
    const id = `${++promptNotes.seq}`;
    promptNotes.map.set(id, { cell, requestId, card });
    notified.cell = cell;
    notified.at = Date.now();
    const title = cell.displayTitle() || baseName(cell.cwd) || 'HQ';
    invoke('notify_actions', { id, title, body: promptSummary(cell, req) })
      .catch(() => notify(cell, `Needs your answer: ${req.display_name || req.tool_name}`));
    return;
  }
  notify(cell, `Needs your answer: ${req.display_name || req.tool_name || 'a question'}`);
}

/** One line for a prompt notification: what is asked, and its command, path or description. */
function promptSummary(cell, req) {
  if (req.tool_name === 'ExitPlanMode') return 'Plan ready: approve it, or keep planning.';
  const input = req.input || {};
  const what = input.command || (input.file_path && relPath(input.file_path, cell.cwd)) || req.description || '';
  const line = `Allow ${req.display_name || req.tool_name}?${what ? ` ${String(what).replace(/\s+/g, ' ').trim()}` : ''}`;
  return line.length > 200 ? line.slice(0, 199) + '…' : line;
}

// Notifications with buttons that may still be answered: id -> { cell, requestId, card }. An
// answer for a card that is gone (answered in HQ, cancelled, or the cell closed) does nothing.
const promptNotes = { seq: 0, map: new Map() };

window.__TAURI__.event.listen('notification-action', ({ payload }) => {
  const note = promptNotes.map.get(payload?.id);
  promptNotes.map.delete(payload?.id);
  if (!note) return;
  const { cell, requestId, card } = note;
  const live = app.cells.includes(cell) && cell.pending.get(requestId) === card;
  if (payload.action === 'click') {
    if (app.cells.includes(cell)) revealCell(cell);
    return;
  }
  if (live) card.notifyAnswers[payload.action === 'approve' ? 'approve' : 'deny']();
}).catch(err => console.error('notification listener failed', err));

// ---------- prompt cue ----------

let cueAt = 0;
let cueAudio = null;

/** A soft two-note chime (ui/cue.wav) for a question or an approval request; several at once sound once. */
function playCue() {
  if (!app.settings.sound || Date.now() - cueAt < 1500) return;
  cueAt = Date.now();
  invoke('play_cue').then(played => { if (!played) chime(); }, chime);
}

/** The chime played by the page, where HQ has no player of its own (Windows). macOS uses afplay,
 * which still sounds while HQ's window is hidden. */
function chime() {
  cueAudio ||= new Audio('cue.wav');
  cueAudio.currentTime = 0;
  cueAudio.play().catch(err => console.warn('chime failed', err));
}

// ---------- slash commands ----------

const slashPop = $('#slash-pop');
// start..end: the "/name" being typed. `picked`: an arrow key chose an item, so Enter completes
// a "/name" typed mid-prompt; otherwise Enter there sends the prompt (it may end in a path).
const slash = { cell: null, items: [], index: 0, start: 0, end: 0, picked: false };
// Commands the CLI lists but answers with "not available here" in a headless session.
const HIDDEN_COMMANDS = new Set(['focus']);

/** Keeps name, argument hint and a short description of each command the CLI listed. */
function sanitizeCommands(list) {
  const seen = new Set();
  const out = [];
  for (const c of Array.isArray(list) ? list : []) {
    if (!c || typeof c.name !== 'string' || !c.name || seen.has(c.name) || HIDDEN_COMMANDS.has(c.name)) continue;
    seen.add(c.name);
    out.push({
      name: c.name,
      hint: typeof c.argumentHint === 'string' ? c.argumentHint : '',
      description: typeof c.description === 'string' ? firstLine(c.description, 140) : '',
      aliases: Array.isArray(c.aliases) ? c.aliases.filter(a => typeof a === 'string') : [],
    });
  }
  return out;
}

function slashClose(cell) {
  if (cell && slash.cell !== cell) return;
  slash.cell = null;
  slashPop.classList.add('hidden');
}

/**
 * The "/name" the caret is in, at the start of the composer or after a space or line break, so
 * a skill can be named mid-prompt. Null when the caret is not in one.
 */
function slashToken(input) {
  const caret = input.selectionStart;
  if (caret == null || caret !== input.selectionEnd) return null;
  const value = input.value;
  const m = /(^|\s)\/([^\s/]*)$/.exec(value.slice(0, caret));
  if (!m) return null;
  const start = m.index + m[1].length;
  const rest = /^[^\s]*/.exec(value.slice(caret))[0];
  return { start, end: caret + rest.length, query: m[2] + rest };
}

/** Shows the commands matching the "/name" the caret is in. */
function slashUpdate(cell) {
  const token = slashToken(cell.input);
  // After other text a lone "/" is not taken as a command until a letter follows it.
  const commands = cell.backend === 'hermes' ? hermes.commands : cell.backend === 'codex' ? codex.commands : cell.backend === 'cloud' ? [] : app.commands;
  if (!token || !commands.length || cell.collapsed || (token.start > 0 && !token.query)) { slashClose(cell); return; }
  const q = token.query.toLowerCase();
  const rank = c => {
    const n = c.name.toLowerCase();
    if (n === q) return 0;
    if (n.startsWith(q)) return 1;
    if (c.aliases.some(a => a.toLowerCase().startsWith(q))) return 2;
    return n.includes(q) ? 3 : 9;
  };
  // After other text, "/x" is as likely a path as a command, so only names starting with it are offered.
  const worst = token.start === 0 ? 9 : 3;
  const items = commands.map(c => [rank(c), c]).filter(([r]) => r < worst)
    .sort((a, b) => a[0] - b[0] || a[1].name.localeCompare(b[1].name)).map(x => x[1]).slice(0, 40);
  if (!items.length) { slashClose(cell); return; }
  Object.assign(slash, { cell, items, index: 0, start: token.start, end: token.end, picked: false });
  renderSlash();
}

function renderSlash() {
  const cell = slash.cell;
  if (!cell) return;
  slashPop.replaceChildren(...slash.items.map((c, i) => {
    const row = h('button', { class: `slash-item${i === slash.index ? ' active' : ''}`, tabindex: '-1', role: 'option' },
      h('span', { class: 'name', text: `/${c.name}` }),
      c.hint ? h('span', { class: 'hint', text: c.hint }) : null,
      h('span', { class: 'desc', text: c.description, title: c.description }));
    row.addEventListener('mousedown', e => { e.preventDefault(); slashComplete(cell, c); }); // mousedown: the textarea keeps its focus
    return row;
  }));
  const view = floatNear(slashPop, cell.input);
  slashPop.classList.remove('hidden');
  const r = cell.input.getBoundingClientRect();
  slashPop.style.width = `${Math.min(420, Math.max(240, r.width))}px`;
  let top = r.top - slashPop.offsetHeight - 4;
  if (top < 8) top = Math.min(r.bottom + 4, view.innerHeight - slashPop.offsetHeight - 8);
  slashPop.style.top = `${top}px`;
  slashPop.style.left = `${Math.max(8, Math.min(r.left, view.innerWidth - slashPop.offsetWidth - 8))}px`;
  slashPop.querySelector('.active').scrollIntoView({ block: 'nearest' });
}

function slashComplete(cell, command) {
  const value = cell.input.value;
  const after = value.slice(slash.end).replace(/^ /, '');
  const insert = `/${command.name} `;
  cell.input.value = value.slice(0, slash.start) + insert + after;
  const caret = slash.start + insert.length;
  cell.input.setSelectionRange(caret, caret);
  slashClose(cell);
  autoGrow(cell.input);
  cell.input.focus();
  saveState();
}

/** Arrow keys pick, Tab or Enter completes, Esc closes. Enter on a name that is already complete sends it. */
function slashKeydown(cell, e) {
  if (slash.cell !== cell || slashPop.classList.contains('hidden') || e.isComposing) return false;
  const current = slash.items[slash.index];
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    slash.index = (slash.index + (e.key === 'ArrowDown' ? 1 : slash.items.length - 1)) % slash.items.length;
    slash.picked = true;
    renderSlash();
    return true;
  }
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation(); // not an interrupt for Claude
    slashClose(cell);
    return true;
  }
  const enterCompletes = e.key === 'Enter' && !e.shiftKey && (slash.start === 0 || slash.picked)
    && cell.input.value.slice(slash.start, slash.end) !== `/${current.name}`;
  if (e.key === 'Tab' || enterCompletes) {
    e.preventDefault();
    slashComplete(cell, current);
    return true;
  }
  return false;
}

// ======================================================================================
// Popup menu (model/effort, MCP servers)
// ======================================================================================

const menu = $('#menu');
const menuState = { anchor: null, cell: null, build: null, point: null };

function openMenu(anchor, cell, build, point = null) {
  if (menuState.anchor === anchor && !point) { closeMenu(); return; }
  Object.assign(menuState, { anchor, cell, build, point }); // point: a right-click's { x, y }, where the menu opens instead
  menu.classList.remove('hidden');
  refreshMenu();
}

function refreshMenu() {
  if (!menuState.anchor) return;
  if (!menuState.anchor.isConnected) { closeMenu(); return; }
  menu.replaceChildren();
  menuState.build(menu);
  positionMenu();
}

/** Opens above the anchor (the composer sits at the bottom of a cell), or below when there is no room. */
function positionMenu() {
  // A header button kept under "…" is display:none; its own menu (AFK, VS Code) opens at the "…" button.
  let anchor = menuState.anchor;
  const view = floatNear(menu, anchor); // a pop-out's menus open in its own window
  const head = anchor.closest('.cell-head');
  if (!anchor.getClientRects().length && head) anchor = head.querySelector('.act-more') || anchor;
  const width = menu.offsetWidth;
  const height = menu.offsetHeight;
  if (menuState.point) {
    const { x, y } = menuState.point;
    menu.style.left = `${Math.max(8, Math.min(x, view.innerWidth - width - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(y, view.innerHeight - height - 8))}px`;
    return;
  }
  const r = anchor.getBoundingClientRect();
  const left = Math.max(8, Math.min(r.left, view.innerWidth - width - 8));
  let top = r.top - height - 4;
  if (top < 8) top = Math.max(8, Math.min(r.bottom + 4, view.innerHeight - height - 8));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

function closeMenu() {
  menu.classList.add('hidden');
  Object.assign(menuState, { anchor: null, cell: null, build: null, point: null });
}

onEveryDoc('mousedown', e => {
  if (menuState.anchor && !menu.contains(e.target) && !menuState.anchor.contains(e.target)) closeMenu();
});

// ======================================================================================
// Board: add / remove / focus / layout
// ======================================================================================

/** The project name's menu: the palette, any colour, a random one, or back to the default. */
function buildColorMenu(menuEl, path) {
  const current = projectColor(path).toLowerCase();
  const swatches = h('div', { class: 'swatches' }, PROJECT_COLORS.map(color => h('button', {
    class: `swatch${color.toLowerCase() === current ? ' on' : ''}`, style: `--swatch:${color}`, title: color,
    onclick: () => { setProjectColor(path, color); refreshMenu(); },
  })));
  // Live while the picker is dragged; the menu is redrawn only when the picker closes, so it stays open.
  const custom = h('input', { type: 'color', value: current, title: 'Any colour' });
  custom.addEventListener('input', () => setProjectColor(path, custom.value));
  custom.addEventListener('change', () => refreshMenu());
  const item = (name, ico, run) => h('button', { class: 'menu-item', onclick: () => { run(); refreshMenu(); } }, icon(ico), h('span', { class: 'menu-main' }, h('span', { class: 'name', text: name })));
  menuEl.append(...[h('div', { class: 'menu-title', text: `Colour · ${baseName(path) || path}` }), swatches,
    h('label', { class: 'menu-item color-custom' }, icon('symbol-color'), h('span', { class: 'menu-main' }, h('span', { class: 'name', text: 'Custom…' })), custom),
    item('Shuffle', 'refresh', () => shuffleProjectColor(path)),
    Object.hasOwn(projectColorPicks, normPath(path).toLowerCase()) ? item('Reset to default', 'discard', () => setProjectColor(path, null)) : null].filter(Boolean));
}

/** Cells in the same folder belong to one project; they share a color and sit together. */
const projectKey = path => normPath(path).toLowerCase();

/**
 * Adds a cell right after the last open cell of its project, so the grid, the sessions list
 * and the Ctrl+1..9 keys show sessions grouped by project, projects in the order first opened.
 */
function addCell(opts, { restore = false, batch = false, background = false } = {}) {
  // A new cell starts at the detail button's level picked in Settings; a restored one keeps its own.
  if (!restore && opts.detail == null) opts = { ...opts, detail: app.settings.defaultDetail };
  // A session another session started wears its starter's project colour (see Cell.colorCwd).
  const parent = !restore && opts.spawnedBy ? app.cells.find(c => c.hqId === opts.spawnedBy) : null;
  if (parent) opts = { ...opts, colorCwd: parent.colorCwd || parent.cwd };
  // Settings > Started sessions: tucked in the starter's tray (the default), as they rarely need the user.
  // Opened, they take a full place in the grid like any other session.
  if (!restore && opts.spawnedBy && app.settings.childCells === 'dock') opts = { ...opts, collapsed: true };
  const cell = new Cell(opts);
  // A session another session started joins its group, made now if it has none, so related work sits together.
  const starter = !restore && cell.spawnedBy && !cell.group ? app.cells.find(c => c.hqId === cell.spawnedBy) : null;
  if (starter) {
    if (!starter.group) { starter.group = newGroupId(); starter.applyGroup(); }
    cell.group = starter.group;
    cell.applyGroup();
  }
  // The startup restore keeps the saved order, which the user may have dragged away from project order.
  if (batch) app.cells.push(cell);
  else placeCell(cell);
  // A batch (the restore at startup) lays the board out once, when it is done.
  if (!batch) layout();
  // `background`: a session an agent started (mcp.js) must not take the user's keyboard.
  if (!background) focusCell(cell, !batch);
  // Claude starts on the first message, so an empty cell costs no claude process.
  if (restore && cell.hosted) cell.reattach(); // its session kept running: drawn now, even collapsed, so its lines land after the history
  else if (restore) {
    if (cell.collapsed) cell.historyPending = true; // drawn when the cell is first opened
    else cell.loadHistory();
  } else if (!background) {
    rememberFolder(cell.cwd);
  }
  if (!batch) {
    syncAfk(); // a new session joins HQ's AFK
    saveState();
    renderSidebar();
  }
  return cell;
}

/**
 * Puts a cell right after the last cell of its group, or else of its project, so projects stay
 * together in first-opened order; groups (layout.js) are never split.
 */
function placeCell(cell) {
  const i = app.cells.indexOf(cell);
  if (i >= 0) app.cells.splice(i, 1);
  const key = projectKey(cell.cwd);
  const last = cell.group ? app.cells.findLastIndex(c => c.group === cell.group) : app.cells.findLastIndex(c => projectKey(c.cwd) === key);
  if (last >= 0) app.cells.splice(last + 1, 0, cell);
  else app.cells.push(cell);
  keepGroupsTogether();
}

/**
 * The one permission mode each agent runs in, however a session was started (the user, an agent over
 * MCP, a command line, a restore): no prompts. Claude's auto mode; Hermes' "Don't ask (except sensitive
 * paths)" (hermes.rs maps bypassPermissions to dont_ask); Codex's full access; the cloud sandbox's own.
 * There is no other mode to pick; the backends (session.rs, hermes.rs, codex.rs) force the same.
 */
const SESSION_MODE = { claude: 'auto', hermes: 'bypassPermissions', codex: 'bypassPermissions', cloud: 'bypassPermissions' };

/** Opens a new session with the model and effort the user picked last. */
function addNewCell(opts, flags) {
  const backend = opts.backend || 'claude';
  const { model = null, effort = null } = backend === 'hermes' ? hermes.defaults : backend === 'codex' ? codexDefaults() : backend === 'cloud' ? {} : app.defaults;
  return addCell({ model, effort, ...opts }, flags);
}

/** Remembers a model or effort picked in a cell, as the default for new sessions. */
function rememberChoice(choice) {
  app.defaults = { ...app.defaults, ...choice };
  saveState();
}

/** The .code-workspace file the VS Code button opens for a folder, if one was picked. */
function workspaceFor(cwd) {
  return app.workspaces[projectKey(cwd)] || null;
}

function setWorkspace(cwd, path) {
  const key = projectKey(cwd);
  delete app.workspaces[key]; // re-added last, so workspaceDirs() sees it as the newest pick
  if (path) app.workspaces[key] = path;
  for (const c of app.cells) if (projectKey(c.cwd) === key) c.renderCodeButton();
  saveState();
}

/** The folders holding the workspace files picked so far, most recent pick first. */
function workspaceDirs() {
  const dirs = new Map();
  for (const path of Object.values(app.workspaces).reverse()) {
    const dir = parentDir(path);
    if (dir && !dirs.has(projectKey(dir))) dirs.set(projectKey(dir), dir);
  }
  return [...dirs.values()];
}

function parentDir(path) {
  const p = normPath(path);
  const i = p.lastIndexOf('\\');
  // A Unix path keeps its slashes, and the parent of /Users is the root.
  return i > 0 ? nativeSep(p.slice(0, i), path) : i === 0 && String(path).startsWith('/') && p.length > 1 ? '/' : '';
}

/** Keeps string-to-string entries only. */
function sanitizeWorkspaces(w) {
  const out = {};
  for (const [key, path] of Object.entries(w && typeof w === 'object' ? w : {})) {
    if (typeof path === 'string' && path) out[key] = path;
  }
  return out;
}

function sanitizeProjectColors(c) {
  const out = {};
  for (const [key, color] of Object.entries(c && typeof c === 'object' ? c : {})) {
    if (typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color)) out[key] = color;
  }
  return out;
}

/** Gives a folder another colour from the palette, in every cell and list that shows it. */
function shuffleProjectColor(path) {
  const current = projectColor(path);
  const others = PROJECT_COLORS.filter(c => c.toLowerCase() !== current.toLowerCase());
  setProjectColor(path, others[Math.floor(Math.random() * others.length)]);
}

/** A `#rrggbb` colour for the folder, or null for its default; repaints its cells and list rows. */
function setProjectColor(path, color) {
  const key = normPath(path).toLowerCase();
  if (color && /^#[0-9a-f]{6}$/i.test(color)) projectColorPicks[key] = color.toLowerCase();
  else delete projectColorPicks[key];
  for (const c of app.cells) {
    const own = c.colorCwd || c.cwd;
    if (projectKey(own) !== projectKey(path)) continue;
    c.color = projectColor(own);
    c.el.style.setProperty('--proj', c.color);
  }
  for (const c of app.cells) if (c.group) c.applyGroup(); // a group wears its first session's project colour
  renderSidebar();
  saveState();
}

function closeCell(cell) {
  clearTimeout(cell.afkNudgeTimer);
  cell.dispose();
  mcpCellClosed(cell);
  deputyCellClosed(cell);
  if (cell.backend === 'hermes') forgetCachedSessions('Hermes'); // so the resume list shows it
  else if (cell.backend === 'codex') forgetCachedSessions('Codex');
  if (peeked === cell) peeked = null;
  forgetPopout(cell); // its window closes with it
  const i = app.cells.indexOf(cell);
  if (i >= 0) app.cells.splice(i, 1);
  cell.el.remove();
  tidyGroups();
  if (app.maximized === cell) app.maximized = null;
  if (app.focused === cell) {
    app.focused = null;
    const open = app.cells.filter(c => !c.collapsed && !c.win);
    const next = open.find(c => app.cells.indexOf(c) >= i) || open.at(-1) || app.cells[Math.min(i, app.cells.length - 1)];
    if (next) focusCell(next, true);
  }
  layout();
  updateSummary();
  saveState();
}

/** Clicking empty board space (no cell, no sidebar) clears the focus highlight. */
function unfocusAll() {
  if (!app.focused) return;
  app.focused.el.classList.remove('focused');
  app.focused = null;
  if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  renderSidebar();
}
board.addEventListener('mousedown', e => { if (!e.target.closest('.cell')) unfocusAll(); });

function focusCell(cell, focusInput) {
  if (app.focused && app.focused !== cell) app.focused.el.classList.remove('focused');
  const changed = app.focused !== cell;
  app.focused = cell;
  cell.el.classList.add('focused');
  if (cell.unread) { cell.unread = false; cell.refreshState(); }
  if (changed) renderSidebar();
  if (focusInput) {
    const firstInput = cell.promptsMin ? null : cell.prompts.querySelector('input, textarea');
    (firstInput || cell.input).focus();
  }
}

/** Focuses a cell from the sessions list, brings it into view if another is maximized, and flashes it. */
function revealCell(cell) {
  if (cell.win) { focusPopout(cell); return; } // in a window of its own: that window comes to the front
  if (cell.collapsed) cell.setCollapsed(false);
  if (app.maximized && app.maximized !== cell) {
    app.maximized = cell;
    layout();
  }
  focusCell(cell, true);
  cell.el.classList.remove('flash');
  void cell.el.offsetWidth; // restart the animation
  cell.el.classList.add('flash');
  clearTimeout(cell.flashTimer);
  cell.flashTimer = setTimeout(() => cell.el.classList.remove('flash'), 1300);
}

function toggleMaximize(cell) {
  if (cell.win) return; // a pop-out is maximized as a window
  if (cell.collapsed) cell.setCollapsed(false);
  app.maximized = app.maximized === cell ? null : cell;
  layout();
  focusCell(cell, true);
}

/** Collapsing the focused cell hands focus to the nearest open one, so keys never act on a hidden chat. */
function collapseCell(cell, on) {
  if (cell.win) return; // a pop-out is minimized as a window
  cell.setCollapsed(on);
  if (!on) { focusCell(cell, true); return; }
  if (app.focused !== cell) return;
  const i = app.cells.indexOf(cell);
  const open = app.cells.filter(c => !c.collapsed && !c.win);
  const next = open.find(c => app.cells.indexOf(c) > i) || open.at(-1);
  if (next) focusCell(next, true);
}


function updateSummary() {
  let waiting = 0, running = 0, done = 0, background = 0;
  for (const c of app.cells) {
    background += c.bgTasks.length;
    if (c.pending.size) waiting++;
    else if (c.status === 'running') running++;
    else if (c.unread) done++;
  }
  const pills = [];
  if (waiting) pills.push(h('span', { class: 'pill waiting', text: `${waiting} waiting on you` }));
  if (done) pills.push(h('span', { class: 'pill done', text: `${done} finished` }));
  if (running) pills.push(h('span', { class: 'pill running', text: `${running} working` }));
  if (background) pills.push(h('span', { class: 'pill background', text: `${background} background task${background === 1 ? '' : 's'}` }));
  $('#summary').replaceChildren(...pills);
  const name = build.profile ? `HQ (${build.profile})` : 'HQ';
  document.title = waiting ? `(${waiting}) ${name}` : name;
  renderSidebar();
}

// ======================================================================================
// Sessions list (collapsible sidebar)
// ======================================================================================

const sidebar = $('#sidebar');
const sessionList = $('#session-list');
const searchInput = $('#session-search');
let sidebarFrame = 0;

function stateOf(cell) {
  if (cell.missing) return ['state-exited', 'Folder missing'];
  if (cell.pending.size) return ['state-waiting', 'Waiting on you'];
  if (cell.status === 'running') return ['state-running', 'Working'];
  if (cell.bgTasks.length) return ['state-bg', `${cell.bgTasks.length} in background`];
  if (cell.unread) return ['unread', 'Finished'];
  if (cell.status === 'exited') return ['state-exited', 'Stopped'];
  if (!cell.sessionId && cell.proc == null) return ['', 'New'];
  return ['', 'Idle'];
}

function matchesQuery(cell, terms) {
  if (!terms.length) return true;
  const hay = [baseName(cell.cwd), cell.cwd, cell.customTitle, cell.title, cell.lastReply].join('\n').toLowerCase();
  return terms.every(t => hay.includes(t));
}

/** Redraws the list at most once per frame; cells call this on every state change. */
function renderSidebar() {
  if (!app.sidebarOpen || sidebarFrame) return;
  sidebarFrame = requestAnimationFrame(() => {
    sidebarFrame = 0;
    const terms = app.query.toLowerCase().split(/\s+/).filter(Boolean);
    const rows = [];
    app.cells.forEach((cell, i) => {
      if (!matchesQuery(cell, terms)) return;
      const [cls, label] = stateOf(cell);
      const row = h('button', { class: `session ${cls}${cell === app.focused ? ' active' : ''}${cell.parentCell() ? ' child' : ''}`, title: cell.cwd },
        h('span', { class: 'status-dot' }),
        h('span', { class: 'session-main' },
          h('span', { class: 'session-line' },
            h('span', { class: 'session-name', text: baseName(cell.colorCwd || cell.cwd) || cell.cwd }),
            h('span', { class: 'session-state', text: label })),
          h('span', { class: 'session-title', text: cell.displayTitle() || 'No messages yet' }),
          cell.sideTaskLine ? h('span', { class: 'session-tasks', text: cell.sideTaskLine }) : null,
          cell.lastReply ? h('span', { class: 'session-reply', text: cell.lastReply }) : null,
          h('span', { class: 'session-path', text: cell.cwd })),
        i < 9 ? h('span', { class: 'session-key', text: `^${i + 1}` }) : null);
      row.style.setProperty('--proj', cell.color);
      row.cell = cell;
      row.addEventListener('click', () => revealCell(cell));
      row.addEventListener('contextmenu', e => { e.preventDefault(); openMenu(row, cell, menuEl => buildSessionMenu(menuEl, cell), { x: e.clientX, y: e.clientY }); });
      rows.push(row);
    });
    if (!rows.length) rows.push(h('div', { class: 'session-empty', text: app.cells.length ? 'No sessions match.' : 'No sessions yet.' }));
    sessionList.replaceChildren(...rows);
    $('#session-count').textContent = app.cells.length ? String(app.cells.length) : '';
  });
}

/** The sessions a starter started, each a link to its cell. */
function buildKidsMenu(menuEl, cell) {
  menuEl.append(h('div', { class: 'menu-title', text: 'Sessions it started' }));
  for (const c of cell.childCells()) {
    const [, label] = stateOf(c);
    const item = h('button', { class: 'menu-item', onclick: () => { closeMenu(); revealCell(c); } },
      h('span', { class: 'status-dot' }),
      h('span', { class: 'menu-main' }, h('span', { class: 'name', text: c.displayTitle() || 'New session' }), h('span', { class: 'desc', text: `${label} · ${c.agent}` })));
    const [cls] = stateOf(c);
    if (cls) item.classList.add(cls); // its dot shows the state, like the sessions list
    menuEl.append(item);
  }
  const kids = cell.childCells();
  const docked = kids.every(c => c.collapsed);
  menuEl.append(h('button', { class: 'menu-item', onclick: () => { closeMenu(); for (const c of kids) if (c.collapsed !== !docked) collapseCell(c, !docked); } },
    icon(docked ? 'screen-normal' : 'chrome-minimize'), h('span', { class: 'menu-main' }, h('span', { class: 'name', text: docked ? 'Open them all' : 'Dock them all' }))));
}

/** Lightly marks the cell a sessions-list row points at while the row is hovered or focused. */
let peeked = null;
function peekCell(cell) {
  if (peeked === cell) return;
  if (peeked) peeked.el.classList.remove('peek');
  peeked = cell;
  if (cell) cell.el.classList.add('peek');
}
const rowCell = e => {
  const row = e.target.closest && e.target.closest('.session');
  return (row && row.cell) || null;
};
sessionList.addEventListener('mouseover', e => peekCell(rowCell(e)));
sessionList.addEventListener('mouseleave', () => peekCell(null));
sessionList.addEventListener('focusin', e => peekCell(rowCell(e)));
sessionList.addEventListener('focusout', () => peekCell(null));

function setSidebar(open, focusSearch) {
  app.sidebarOpen = open;
  if (!open) peekCell(null);
  sidebar.classList.toggle('hidden', !open);
  $('#toggle-sidebar').classList.toggle('on', open);
  if (open) {
    renderSidebar();
    if (focusSearch) searchInput.focus();
  }
  saveState();
}

$('#toggle-sidebar').addEventListener('click', () => setSidebar(!app.sidebarOpen, false));
searchInput.addEventListener('input', () => {
  app.query = searchInput.value;
  renderSidebar();
});
searchInput.addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    e.stopPropagation();
    if (searchInput.value) { searchInput.value = ''; app.query = ''; renderSidebar(); }
    else if (app.focused) focusCell(app.focused, true);
  } else if (e.key === 'Enter') {
    e.preventDefault();
    const first = sessionList.querySelector('.session');
    if (first) first.click();
  } else if (e.key === 'ArrowDown') {
    e.preventDefault();
    const first = sessionList.querySelector('.session');
    if (first) first.focus();
  }
});
sessionList.addEventListener('keydown', e => {
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  e.preventDefault();
  const rows = [...sessionList.querySelectorAll('.session')];
  const i = rows.indexOf(document.activeElement);
  if (e.key === 'ArrowUp' && i <= 0) { searchInput.focus(); return; }
  const next = rows[Math.min(rows.length - 1, i + 1 - (e.key === 'ArrowUp' ? 2 : 0))];
  if (next) next.focus();
});

// ======================================================================================
// New-session picker
// ======================================================================================

const picker = $('#picker');
let pickerIndex = -1;
let pickerSeq = 0; // a later openPicker wins, so fast clicks on the sort switch or forget never list folders twice

async function openPicker() {
  closeResumer();
  closeTokens();
  const seq = ++pickerSeq;
  const list = $('#picker-recent');
  const exists = await Promise.all(app.recent.map(p => invoke('folder_exists', { path: p }).catch(() => false)));
  if (seq !== pickerSeq) return;
  list.replaceChildren();
  // app.recent is kept last-used first (rememberFolder), so 'recent' is its own order.
  const paths = app.recent.filter((_, i) => exists[i]);
  if (app.pickerSort === 'name') paths.sort((a, b) => (baseName(a) || a).localeCompare(baseName(b) || b, undefined, { sensitivity: 'base', numeric: true }) || a.localeCompare(b));
  paths.forEach(path => {
    const forget = h('span', { class: 'icon-btn forget', title: 'Remove from list' }, icon('close'));
    forget.addEventListener('click', e => {
      e.stopPropagation();
      app.recent = app.recent.filter(p => p !== path);
      saveState();
      openPicker();
    });
    const row = h('button', { class: 'picker-item', 'data-path': path, onclick: () => { closePicker(); addNewCell({ cwd: path, backend: pickerBackend() }); } },
      icon('folder'), h('span', { class: 'name', text: baseName(path) || path }), h('span', { class: 'path', text: path }), forget);
    row.style.setProperty('--proj', projectColor(path)); // the colour its cells will wear
    list.append(row);
  });
  pickerIndex = -1;
  agentPickerSwitch(picker);
  pickerSortSwitch(picker, paths.length > 1);
  picker.classList.remove('hidden');
  if (!list.children.length) browseFolder();
  else picker.querySelector('.picker-item').focus();
}

function closePicker() {
  picker.classList.add('hidden');
}

/** The agents this build can start, in the order the switch shows them. */
function availableBackends() {
  return ['claude', 'codex', 'hermes', 'cloud'].filter(b => b === 'claude' || (Array.isArray(build.backends) && build.backends.includes(b)));
}

/** The agent the new-session picker is set to. */
function pickerBackend() {
  return app.nextBackend !== 'cloud' && availableBackends().includes(app.nextBackend) ? app.nextBackend : 'claude';
}

/** The Claude / Codex / Hermes switch at the top of the new-session picker, when this build has more than Claude. */
function agentPickerSwitch(picker) {
  let row = picker.querySelector('.picker-agent');
  const backends = availableBackends();
  if (backends.length < 2) {
    if (row) row.remove();
    return;
  }
  if (!row) {
    row = h('div', { class: 'segmented picker-agent', title: 'Which agent the new session runs' });
    picker.querySelector('.picker-title').after(row);
  }
  const current = pickerBackend();
  row.replaceChildren(...backends.map(b => h('button', {
    class: current === b ? 'on' : '',
    onclick: e => {
      e.stopPropagation();
      if (b === 'cloud') {
        if (!app.apiKeyHint) { e.currentTarget.title = 'Cloud sessions run on an API key: save one in Settings first'; openSettings && openSettings(); return; }
        closePicker(); addNewCell({ cwd: CLOUD_CWD, backend: 'cloud' }); return;
      } // no folder: the container starts empty
      app.nextBackend = b;
      saveState();
      agentPickerSwitch(picker);
    },
  }, AGENT_NAMES[b])));
}

/** The Recent / A-Z switch over the new-session picker's folders, shown when there are two or more. */
function pickerSortSwitch(picker, show) {
  let row = picker.querySelector('.picker-sort');
  if (!show) {
    if (row) row.remove();
    return;
  }
  if (!row) {
    row = h('div', { class: 'segmented picker-sort', title: 'Order the folders' });
    picker.querySelector('#picker-recent').before(row);
  }
  row.replaceChildren(...[['recent', 'Last used'], ['name', 'A-Z']].map(([key, label]) => h('button', {
    class: app.pickerSort === key ? 'on' : '',
    onclick: e => {
      e.stopPropagation();
      if (app.pickerSort === key) return;
      app.pickerSort = key;
      saveState();
      openPicker();
    },
  }, label)));
}

async function browseFolder() {
  closePicker();
  const path = await invoke('pick_folder').catch(() => null);
  if (path) addNewCell({ cwd: path, backend: pickerBackend() });
}

function rememberFolder(path) {
  if (path === CLOUD_CWD) return;
  app.recent = [path, ...app.recent.filter(p => p.toLowerCase() !== path.toLowerCase())].slice(0, MAX_RECENT);
}

picker.addEventListener('keydown', e => {
  const items = [...picker.querySelectorAll('.picker-item')];
  if (e.key === 'Escape') { e.stopPropagation(); closePicker(); return; }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const cur = items.indexOf(document.activeElement);
    const next = e.key === 'ArrowDown' ? Math.min(cur + 1, items.length - 1) : Math.max(cur - 1, 0);
    items[next].focus();
  }
});
document.addEventListener('mousedown', e => {
  if (!picker.classList.contains('hidden') && !picker.contains(e.target) && !e.target.closest('#new-session, #empty-new')) closePicker();
});
$('#picker-browse').addEventListener('click', browseFolder);
$('#new-session').addEventListener('click', () => (picker.classList.contains('hidden') ? openPicker() : closePicker()));
$('#empty-new').addEventListener('click', openPicker);

// ======================================================================================
// Resume a session started elsewhere (VS Code, the terminal, or an earlier HQ cell)
// ======================================================================================

const resumer = $('#resumer');
const resumeList = $('#resume-list');
const resumeSearch = $('#resume-search');
const SOURCE_LABELS = { 'claude-vscode': 'VS Code', cli: 'Terminal', 'sdk-cli': 'HQ', 'claude-desktop': 'Desktop' };
/** The resume filter for sessions other agents started headless (`claude -p`); kept out of the rest. */
const AGENTS_SOURCE = 'agents';
// Claude sessions read for the list: enough to reach back a few days (the backend caps it at 500).
const RESUME_LIMIT = 200;
// A transcript written this recently may still be open somewhere else.
const RECENTLY_ACTIVE_MS = 5 * 60 * 1000;
const resumeProject = $('#resume-project');
// `all`: the newest sessions from every folder, which the folder list is built from.
// `project`: the folder picked in the list ('' for all); its sessions are fetched on their own,
// so older ones show too. `seq` drops a reply that a newer request has overtaken.
const resumeDay = $('#resume-day');
const resumeState = { sessions: [], all: [], project: '', day: '', source: '', loading: false, error: null, seq: 0,
  deep: false, hits: [], deepLoading: false, deepError: null, deepSeq: 0 }; // deep: search inside the conversations

async function openResumer() {
  closePicker();
  closeSettings();
  closeTokens();
  closeMenu();
  resumer.classList.remove('hidden');
  resumeSearch.value = '';
  resumeState.project = '';
  resumeState.day = '';
  renderDayOptions(); // cleared until the list is read and counted
  hermesResumeFilter($('#resume-filters'));
  codexResumeFilter($('#resume-filters')); // after HQ's too, so before Hermes
  renderProjectOptions();
  resumeSearch.focus();
  await loadResumeSessions();
}

async function loadResumeSessions() {
  const seq = ++resumeState.seq;
  const cwd = resumeState.project || null;
  resumeState.loading = true;
  resumeState.error = null;
  renderResumeList();
  let sessions = null;
  let error = null;
  const agents = resumeState.source === AGENTS_SOURCE;
  const others = agents ? null : otherSessions(cwd); // read alongside, added once Claude's are shown
  resumeState.othersLoading = others ? others.names : false;
  try {
    sessions = await invoke('list_sessions', { limit: RESUME_LIMIT, cwd, agents });
  } catch (err) {
    error = String(err);
  }
  if (seq !== resumeState.seq) return;
  if (sessions) {
    resumeState.sessions = sessions;
    if (!cwd && !agents) {
      resumeState.all = sessions;
      renderProjectOptions();
    }
  }
  resumeState.error = error;
  resumeState.loading = false;
  renderResumeList();
  if (!others) return;
  const extra = await others.list;
  if (seq !== resumeState.seq) return;
  resumeState.othersLoading = false;
  if (!extra.length) { renderResumeList(); return; }
  resumeState.error = null;
  resumeState.sessions = [...(sessions || []), ...extra].sort((a, b) => b.modifiedMs - a.modifiedMs);
  if (!cwd) {
    resumeState.all = resumeState.sessions;
    renderProjectOptions();
  }
  renderResumeList();
}

/**
 * Codex's and Hermes' sessions for the resume list, each read by a short-lived helper: `list`
 * resolves to all of them, `names` says whose are coming. Null when neither is asked for.
 */
function otherSessions(cwd) {
  const sources = [['Codex', () => codexSessions(cwd)], ['Hermes', () => hermesSessions(cwd)]]
    .map(([name, read]) => [name, cachedSessions(name, cwd, read)]).filter(([, p]) => p);
  if (!sources.length) return null;
  return { names: sources.map(([n]) => n).join(' and '), list: Promise.all(sources.map(([, p]) => p)).then(lists => lists.flat()) };
}

// Listing Codex's or Hermes' sessions starts a helper that takes seconds, so a resume dialog reopened
// soon after reuses the last list for that folder. Closing one of that agent's cells drops it, so the
// session just closed shows; an empty list (also what a failed read gives) is not kept.
const OTHER_SESSIONS_TTL_MS = 5 * 60 * 1000;
const otherSessionsCache = new Map(); // "<agent>\n<folder>" -> { at, list: Promise }

/** The agent's session list for the folder: the one read in the last few minutes, else `read()`'s. */
function cachedSessions(agent, cwd, read) {
  const key = `${agent}\n${cwd || ''}`;
  const hit = otherSessionsCache.get(key);
  if (hit && Date.now() - hit.at < OTHER_SESSIONS_TTL_MS) return hit.list;
  const list = read();
  if (!list) return null;
  const entry = { at: Date.now(), list };
  otherSessionsCache.set(key, entry);
  list.then(l => { if (!l.length && otherSessionsCache.get(key) === entry) otherSessionsCache.delete(key); });
  return list;
}

/** Forgets the cached session lists of an agent ('Codex', 'Hermes'), or of all with none given. */
function forgetCachedSessions(agent) {
  for (const key of otherSessionsCache.keys()) if (!agent || key.startsWith(`${agent}\n`)) otherSessionsCache.delete(key);
}

/** Every folder with a recent session, an open cell or a place in the recent list, by name. */
function renderProjectOptions() {
  const folders = new Map();
  const add = path => { if (path && !folders.has(projectKey(path))) folders.set(projectKey(path), path); };
  resumeState.all.forEach(s => add(s.cwd));
  app.cells.forEach(c => add(c.cwd));
  app.recent.forEach(add);
  add(resumeState.project);
  const name = path => baseName(path) || path;
  const counts = new Map();
  for (const path of folders.values()) counts.set(name(path).toLowerCase(), (counts.get(name(path).toLowerCase()) || 0) + 1);
  const sorted = [...folders.values()].sort((a, b) => name(a).localeCompare(name(b), undefined, { sensitivity: 'base' }) || a.localeCompare(b));
  resumeProject.replaceChildren(h('option', { value: '', text: 'All folders' }), ...sorted.map(path => h('option', {
    value: path, title: path,
    text: counts.get(name(path).toLowerCase()) > 1 ? `${name(path)} — ${path}` : name(path), // two folders share a name
  })));
  resumeProject.value = resumeState.project;
  resumeProject.classList.toggle('on', !!resumeState.project);
}

const UNKNOWN_DAY = '?';
/** A local calendar day, "2026-11-11", for grouping and filtering the resume list by when a session was last used. */
function dayKey(ms) {
  if (!(ms > 0)) return UNKNOWN_DAY; // Codex and Hermes give 0 when they cannot tell
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** "Today", "Yesterday", "Mon, Nov 9", or with the year when it is not this one. */
function dayLabel(key) {
  if (key === UNKNOWN_DAY) return 'Unknown date';
  const [y, m, d] = key.split('-').map(Number);
  const now = new Date();
  if (key === dayKey(now)) return 'Today';
  if (key === dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1))) return 'Yesterday';
  return new Date(y, m - 1, d).toLocaleDateString([], y === now.getFullYear()
    ? { weekday: 'short', month: 'short', day: 'numeric' } : { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' });
}

/** The days in `counts` (day key → sessions the other filters let through), newest first, the unknown day last. */
function renderDayOptions(counts = new Map()) {
  if (resumeState.day && !counts.has(resumeState.day)) counts.set(resumeState.day, 0); // keeps the pick while a folder's list loads
  const days = [...counts.keys()].sort((a, b) => (a === UNKNOWN_DAY) - (b === UNKNOWN_DAY) || b.localeCompare(a));
  resumeDay.replaceChildren(h('option', { value: '', text: 'Any day' }),
    ...days.map(k => h('option', { value: k, text: `${dayLabel(k)} (${counts.get(k)})` })));
  resumeDay.value = resumeState.day;
  resumeDay.classList.toggle('on', !!resumeState.day);
  resumeDay.disabled = resumeState.deep; // the search inside conversations has its own dates
}

function closeResumer() {
  resumer.classList.add('hidden');
}

/** "14:05" today, "Oct 3 14:05" this year, else with the year. */
function shortDateTime(ms) {
  const d = new Date(ms);
  const now = new Date();
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return time;
  const date = d.toLocaleDateString([], d.getFullYear() === now.getFullYear() ? { month: 'short', day: 'numeric' } : { year: 'numeric', month: 'short', day: 'numeric' });
  return `${date} ${time}`;
}

function timeAgo(ms) {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 7 * 86400) return `${Math.floor(s / 86400)}d ago`;
  return new Date(ms).toLocaleDateString();
}

/** Matches of the search inside conversations, streamed in by the backend. */
function renderDeepHits() {
  const q = resumeSearch.value.trim();
  const rows = [];
  for (const hit of resumeState.hits) {
    const at = Date.parse(hit.timestamp) || 0;
    const info = { sessionId: hit.sessionId, cwd: hit.cwd, title: hit.title, lastPrompt: hit.snippet, modifiedMs: at };
    const open = app.cells.find(c => c.sessionId === hit.sessionId);
    const snippet = h('span', { class: 'snippet' });
    const lower = hit.snippet.toLowerCase();
    const i = lower.indexOf(q.toLowerCase());
    if (i >= 0) snippet.append(hit.snippet.slice(0, i), h('mark', { text: hit.snippet.slice(i, i + q.length) }), hit.snippet.slice(i + q.length));
    else snippet.textContent = hit.snippet;
    const row = h('button', { class: 'hit', disabled: hit.cwdExists === false, title: `${hit.cwd}\n${hit.sessionId}` },
      h('span', { class: 'resume-line' }, h('span', { class: 'resume-title', text: hit.title || '(no title)' }),
        open ? h('span', { class: 'badge on', text: 'Open in HQ' }) : null,
        hit.cwdExists === false ? h('span', { class: 'badge err', text: 'Folder missing' }) : null,
        at ? h('span', { class: 'resume-time', text: timeAgo(at) }) : null),
      snippet,
      h('span', { class: 'resume-path', text: `${hit.role === 'user' ? 'You' : 'Claude'} · ${hit.cwd}` }));
    row.style.setProperty('--proj', projectColor(hit.cwd));
    row.addEventListener('click', () => resumeSession(info, false));
    rows.push(row);
  }
  if (!rows.length) {
    const text = resumeState.deepError || (q.length < 2 ? 'Type at least two characters to search inside conversations.' : resumeState.deepLoading ? 'Searching…' : 'No conversation contains that text.');
    rows.push(h('div', { class: `session-empty${resumeState.deepError ? ' error' : ''}`, text }));
  } else if (resumeState.deepLoading) {
    rows.push(h('div', { class: 'session-empty', text: 'Searching…' }));
  }
  resumeList.replaceChildren(...rows);
}

/** Starts the search inside conversations; a newer search (or leaving the mode) drops the older one's hits. */
function runDeepSearch() {
  const q = resumeSearch.value.trim();
  const seq = ++resumeState.deepSeq;
  resumeState.hits = [];
  resumeState.deepError = null;
  resumeState.deepLoading = q.length >= 2;
  renderResumeList();
  if (q.length < 2) return;
  let frame = 0;
  const channel = new Channel();
  channel.onmessage = hit => {
    if (seq !== resumeState.deepSeq) return;
    for (const one of Array.isArray(hit) ? hit : [hit]) if (one && typeof one.snippet === 'string') resumeState.hits.push(one);
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; renderResumeList(); });
  };
  invoke('search_sessions', { query: q, cwd: resumeState.project || null, limit: 100, onHit: channel })
    .catch(err => { if (seq === resumeState.deepSeq) resumeState.deepError = String(err); })
    .finally(() => { if (seq === resumeState.deepSeq) { resumeState.deepLoading = false; renderResumeList(); } });
}

function renderResumeList() {
  if (resumeState.deep) { renderDayOptions(); renderDeepHits(); return; }
  if (resumeState.loading && !resumeState.sessions.length) {
    resumeList.replaceChildren(h('div', { class: 'session-empty', text: 'Reading sessions…' }));
    return;
  }
  if (resumeState.error) {
    resumeList.replaceChildren(h('div', { class: 'session-empty error', text: resumeState.error }));
    return;
  }
  const terms = resumeSearch.value.toLowerCase().split(/\s+/).filter(Boolean);
  const project = resumeState.project ? projectKey(resumeState.project) : null;
  const rows = [];
  let lastDay = null;
  const dayCounts = new Map(); // what the day list offers: the sessions every other filter lets through
  for (const info of resumeState.sessions) {
    if (resumeState.source && resumeState.source !== AGENTS_SOURCE && info.entrypoint !== resumeState.source) continue;
    if (project && projectKey(info.cwd) !== project && !(info.lastCwd && projectKey(info.lastCwd) === project)) continue;
    const title = info.title || info.lastPrompt || '(no prompt)';
    const hay = [title, info.lastPrompt, info.cwd, info.lastCwd].join('\n').toLowerCase();
    if (!terms.every(t => hay.includes(t))) continue;
    const day = dayKey(info.modifiedMs);
    dayCounts.set(day, (dayCounts.get(day) || 0) + 1);
    if (resumeState.day && day !== resumeState.day) continue;

    const open = app.cells.find(c => c.sessionId === info.sessionId);
    const recent = Date.now() - info.modifiedMs < RECENTLY_ACTIVE_MS;
    const source = info.agent ? 'Agent' : SOURCE_LABELS[info.entrypoint] || info.entrypoint || '';
    const badges = [
      source ? h('span', { class: 'badge', text: source }) : null,
      open ? h('span', { class: 'badge on', text: 'Open in HQ' }) : null,
      recent && !open ? h('span', { class: 'badge warn', text: 'Active', title: 'Changed in the last few minutes. If it is still open in VS Code or a terminal, close it there first, or fork it instead.' }) : null,
      !info.cwdExists ? h('span', { class: 'badge err', text: 'Folder missing' }) : null,
    ];
    const fork = h('button', { class: 'icon-btn fork', title: 'Fork: continue in a copy and leave the original untouched' }, icon('repo-forked'));
    fork.addEventListener('click', e => { e.stopPropagation(); resumeSession(info, true); });
    const startedMs = Date.parse(info.started || '');
    const started = Number.isFinite(startedMs) ? h('span', { class: 'resume-started', text: `started ${shortDateTime(startedMs)}`, title: `Started ${new Date(startedMs).toLocaleString()}` }) : null;
    // The folder it started in: the session is resumed there. A click shows only that folder's sessions.
    const path = h('span', { class: 'resume-path filter-link', text: info.cwd, title: 'Show only sessions from this folder' });
    path.addEventListener('click', e => { e.stopPropagation(); setResumeProject(info.cwd); });
    const row = h('button', { class: 'resume-item', disabled: !info.cwdExists, title: `${info.cwd}\n${info.sessionId}` },
      h('span', { class: 'resume-main' },
        h('span', { class: 'resume-line' }, h('span', { class: 'resume-title', text: title }), started,
          h('span', { class: 'resume-time', text: `· ${timeAgo(info.modifiedMs)}`, title: `Last used ${new Date(info.modifiedMs).toLocaleString()}` })),
        info.title && info.lastPrompt ? h('span', { class: 'resume-prompt', text: info.lastPrompt }) : null,
        h('span', { class: 'resume-line' }, path, badges),
        info.lastCwd ? h('span', { class: 'resume-moved', text: `last used in ${info.lastCwd}`, title: info.lastCwd }) : null),
      open || !info.cwdExists ? null : fork);
    row.style.setProperty('--proj', projectColor(info.cwd));
    row.addEventListener('click', () => resumeSession(info, false));
    if (day !== lastDay) { rows.push(h('div', { class: 'resume-day', text: dayLabel(day) })); lastDay = day; } // the list is newest first
    rows.push(row);
  }
  if (!rows.length) {
    const text = resumeState.loading ? 'Reading sessions…' : resumeState.sessions.length ? 'No sessions match.' : 'No sessions found.';
    rows.push(h('div', { class: 'session-empty', text }));
  }
  renderDayOptions(dayCounts);
  if (resumeState.othersLoading && !resumeState.loading) rows.unshift(h('div', { class: 'session-empty hermes-loading', text: `Loading ${resumeState.othersLoading} sessions…` }));
  resumeList.replaceChildren(...rows);
}

function resumeSession(info, fork) {
  closeResumer();
  const open = app.cells.find(c => c.sessionId === info.sessionId);
  if (open && !fork) { revealCell(open); return; }
  rememberFolder(info.cwd);
  const cell = addNewCell({ cwd: info.cwd, sessionId: info.sessionId, title: info.title || info.lastPrompt || '', fork, backend: info.backend }, { restore: true });
  // Read by loadHistory once the transcript is drawn, so it lands at the bottom where it is seen.
  if (!fork && Date.now() - info.modifiedMs < RECENTLY_ACTIVE_MS) {
    cell.resumeWarning = `This session changed ${timeAgo(info.modifiedMs)}. If it is still open in VS Code or a terminal, close it there before you send a message here.`;
  }
  revealCell(cell);
}

let deepTimer = 0;
resumeSearch.addEventListener('input', () => {
  if (!resumeState.deep) { renderResumeList(); return; }
  clearTimeout(deepTimer);
  deepTimer = setTimeout(runDeepSearch, 300);
});
$('#resume-deep').addEventListener('click', e => {
  resumeState.deep = !resumeState.deep;
  e.currentTarget.classList.toggle('on', resumeState.deep);
  resumeSearch.placeholder = resumeState.deep ? 'Search inside conversations' : 'Search by title, prompt or folder';
  resumeSearch.focus();
  if (resumeState.deep) runDeepSearch();
  else { resumeState.deepSeq++; renderResumeList(); }
});
$('#resume-filters').addEventListener('click', e => {
  const btn = e.target.closest('button');
  if (!btn || btn.id === 'resume-deep') return;
  const reload = (resumeState.source === AGENTS_SOURCE) !== (btn.dataset.source === AGENTS_SOURCE);
  resumeState.source = btn.dataset.source;
  for (const b of $('#resume-filters').querySelectorAll('button')) b.classList.toggle('on', b === btn);
  if (reload) loadResumeSessions(); // agents' sessions are listed apart, so the list is read again
  else renderResumeList();
});
/** Shows only the sessions from one folder ('' for every folder). */
function setResumeProject(path) {
  // The list keeps one spelling per folder, so a path written another way picks that option.
  const listed = [...resumeProject.options].find(o => o.value && projectKey(o.value) === projectKey(path));
  if (listed) path = listed.value;
  resumeState.project = path;
  if (path && resumeProject.value !== path) renderProjectOptions(); // adds the folder if the list lacks it
  resumeProject.value = path;
  resumeProject.classList.toggle('on', !!path);
  if (resumeState.deep) { runDeepSearch(); return; }
  if (!path) resumeState.sessions = resumeState.all;
  renderResumeList(); // the sessions already loaded for that folder show at once
  loadResumeSessions();
}

resumeProject.addEventListener('change', () => setResumeProject(resumeProject.value));
resumeDay.addEventListener('change', () => {
  resumeState.day = resumeDay.value;
  resumeDay.classList.toggle('on', !!resumeState.day);
  renderResumeList();
});
resumer.addEventListener('keydown', e => {
  const items = [...resumeList.querySelectorAll('.resume-item:not([disabled]), .hit:not([disabled])')];
  if (e.key === 'Escape') { e.stopPropagation(); closeResumer(); return; }
  if (e.target === resumeProject || e.target === resumeDay) return; // the arrow keys pick an option there
  if (e.key === 'Enter' && document.activeElement === resumeSearch) {
    e.preventDefault();
    if (items[0]) items[0].click();
  } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const cur = items.indexOf(document.activeElement);
    if (e.key === 'ArrowUp' && cur <= 0) { resumeSearch.focus(); return; }
    const next = items[e.key === 'ArrowDown' ? Math.min(cur + 1, items.length - 1) : cur - 1];
    if (next) next.focus();
  }
});
document.addEventListener('mousedown', e => {
  if (!resumer.classList.contains('hidden') && !resumer.contains(e.target) && !e.target.closest('#resume-session')) closeResumer();
});
$('#resume-session').addEventListener('click', () => (resumer.classList.contains('hidden') ? openResumer() : closeResumer()));

// ======================================================================================
// Plan usage (5-hour and weekly limits)
// ======================================================================================

const usagePill = $('#usage');
const usagePop = $('#usage-pop');
const usage = { data: null, fetchedAt: 0, loading: null, error: null, timer: null };
const USAGE_EVERY_MS = 5 * 60 * 1000;       // while a session is running, asking it is free
const USAGE_PROBE_EVERY_MS = 15 * 60 * 1000; // otherwise a short-lived claude is started to ask
const USAGE_STALE_MS = 2 * 60 * 1000;
// The API key balance (usage popup + Settings) is hidden: the Console has no balance API, so it can't be kept right. Flip to show it again.
const SHOW_API_BALANCE = false;

/** Green at 0%, yellow at 60%, red at 100%. */
const HEAT_STOPS = [[0, [76, 255, 46]], [60, [245, 239, 71]], [100, [240, 14, 14]]];

function heat(percent) {
  const p = Math.max(0, Math.min(100, percent));
  let i = 0;
  while (i < HEAT_STOPS.length - 2 && p > HEAT_STOPS[i + 1][0]) i++;
  const [p0, c0] = HEAT_STOPS[i];
  const [p1, c1] = HEAT_STOPS[i + 1];
  const t = (p - p0) / (p1 - p0);
  return c0.map((v, k) => Math.round(v + (c1[k] - v) * t));
}

function heatCss(percent) {
  return `rgb(${heat(percent).join(',')})`;
}

/** Dark text on the bright end of the scale, white on the red end. */
function heatText(percent) {
  const [r, g, b] = heat(percent);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 140 ? '#1b1b1b' : '#ffffff';
}

const LIMIT_LABELS = {
  five_hour: '5-hour session',
  seven_day: 'Weekly · all models',
  seven_day_opus: 'Weekly · Opus',
  seven_day_sonnet: 'Weekly · Sonnet',
};

/**
 * Names for the dollar credits Claude's usage reply lists among its limits under code names. One
 * HQ does not know shows its own `label`, else "Credits".
 */
const CREDIT_LABELS = {
  iguana_necktie: 'Cloud credits',
  cinder_cove: 'Claude Code and Cowork credit',
};

/** A `{ amount_minor, exponent }` money value in whole units, or null. */
function moneyValue(m) {
  if (!m || typeof m !== 'object' || !Number.isFinite(m.amount_minor)) return null;
  return m.amount_minor / 10 ** (Number.isInteger(m.exponent) ? m.exponent : 2);
}

/** The account's credits that have something left: dollar allowances among the limits, and a prepaid balance. */
function sanitizeCredits(r) {
  const credits = [];
  for (const [key, l] of Object.entries((r && r.rate_limits) || {})) {
    if (!l || typeof l !== 'object' || LIMIT_LABELS[key] || !(typeof l.limit_dollars === 'number' && l.limit_dollars > 0)) continue;
    const used = typeof l.used_dollars === 'number' ? l.used_dollars : null;
    const left = typeof l.remaining_dollars === 'number' ? l.remaining_dollars : used != null ? l.limit_dollars - used : null;
    if (!(left > 0)) continue;
    const label = CREDIT_LABELS[key] || (typeof l.label === 'string' && l.label.trim() ? l.label.trim().slice(0, 60) : 'Credits');
    credits.push({ key, label, left, limit: l.limit_dollars, resetsAt: Date.parse(l.resets_at) || null });
  }
  const balance = moneyValue(r && r.spend && r.spend.balance);
  if (balance > 0) credits.push({ key: 'balance', label: 'Usage credits', left: balance, limit: null, resetsAt: null });
  return credits;
}

/** Keeps only the limits HQ shows. Unknown or missing fields are skipped, never guessed. */
function sanitizeUsage(r) {
  const rows = [];
  const rl = (r && r.rate_limits) || {};
  for (const [key, label] of Object.entries(LIMIT_LABELS)) {
    const l = rl[key];
    if (l && typeof l.utilization === 'number') rows.push({ key, label, percent: Math.round(l.utilization), resetsAt: Date.parse(l.resets_at) || null });
  }
  // Newer CLIs also list per-model weekly limits.
  for (const l of Array.isArray(r && r.limits) ? r.limits : []) {
    if (l.kind !== 'weekly_scoped' || typeof l.percent !== 'number') continue;
    const name = l.scope && l.scope.model && l.scope.model.display_name;
    if (!name || rows.some(x => x.label === `Weekly · ${name}`)) continue;
    rows.push({ key: `scoped-${name}`, label: `Weekly · ${name}`, percent: Math.round(l.percent), resetsAt: Date.parse(l.resets_at) || null });
  }
  return { plan: typeof (r && r.subscription_type) === 'string' ? r.subscription_type : null, available: !!(r && r.rate_limits_available), rows, credits: sanitizeCredits(r) };
}

function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise(resolve => setTimeout(() => resolve(null), ms))]);
}

/** How long a session switched to API credits waits to try the plan again when HQ cannot tell when the plan's usage is back. */
const API_RECHECK_MS = 60 * 60 * 1000;

/**
 * A plan session's refused request names the limit and when it resets. The usage credits' own
 * (overage) events are left out: they say nothing about the plan.
 */
function notePlanLimit(info) {
  if (info.status !== 'rejected' || info.rateLimitType === 'overage') return;
  const resetsAt = Number(info.resetsAt) * (Number(info.resetsAt) < 1e12 ? 1000 : 1);
  if (!Number.isFinite(resetsAt) || resetsAt <= Date.now()) return;
  app.planLimitedUntil = Math.max(app.planLimitedUntil, resetsAt);
  saveState();
}

/** When the plan's usage is back (ms), or 0 when nothing says it is out now. Per-model weekly limits count only through a refused request. */
function planLimitedUntil() {
  const now = Date.now();
  let until = app.planLimitedUntil > now ? app.planLimitedUntil : 0;
  for (const r of (usage.data && usage.data.rows) || []) {
    if ((r.key === 'five_hour' || r.key === 'seven_day') && r.percent >= 100 && r.resetsAt > now) until = Math.max(until, r.resetsAt);
  }
  return until;
}

/** Asks a running session for usage when there is one, otherwise starts a short-lived probe. */
function refreshUsage(preferred) {
  if (usage.loading) return usage.loading;
  renderUsage();
  usage.loading = (async () => {
    let reply = null;
    // A session on an API key would report that account, not the plan.
    const cell = [preferred, ...app.cells].find(c => c && c.backend === 'claude' && c.proc != null && !c.closing && !c.procOnApi && c.apiSource !== 'ANTHROPIC_API_KEY');
    if (cell) {
      const r = await withTimeout(cell.control({ subtype: 'get_usage' }), 15000);
      if (r && r.subtype === 'success') reply = r.response;
    }
    if (!reply) {
      await withTimeout(updateClaude(), CLAUDE_UPDATE_WAIT_MS); // the probe must not start claude mid-update
      reply = JSON.parse(await invoke('probe_usage'));
    }
    usage.data = sanitizeUsage(reply);
    usage.error = null;
    usage.fetchedAt = Date.now();
  })().catch(err => {
    usage.error = String(err);
  }).finally(() => {
    usage.loading = null;
    renderUsage();
    scheduleNextUsage();
  });
  renderUsage();
  return usage.loading;
}

/** The latest reset among the plan's limits that are used up (ms), or 0 when none is. */
function usageResetAt() {
  const rows = (usage.data && usage.data.rows) || [];
  return Math.max(0, ...rows.filter(r => r.percent >= 100 && r.resetsAt > Date.now()).map(r => r.resetsAt));
}

const LIMIT_RESUME_PROMPT = 'The usage limit has reset. Continue where you left off.';
const LIMIT_RESUME_CHECK_MS = 60 * 1000;
const LIMIT_RESUME_UNKNOWN_MS = 5 * 60 * 1000;
const LIMIT_RESUME_BLIND_MS = 15 * 60 * 1000; // how long past the reset an unreadable usage holds the "continue" back
let limitResumeTimer = 0;

function watchLimitResumes() {
  if (!limitResumeTimer) limitResumeTimer = setInterval(checkLimitResumes, LIMIT_RESUME_CHECK_MS);
}

/**
 * Sends "continue" to the cells waiting on the usage limit once it is back. Before the known reset
 * nothing is asked; after it, usage is read again (at most every USAGE_EVERY_MS) and a limit that is
 * still used up moves the wait on. The interval also catches up after the computer sleeps.
 */
async function checkLimitResumes() {
  const now = Date.now();
  const armed = app.cells.filter(c => c.limitResume);
  if (!armed.length) { clearInterval(limitResumeTimer); limitResumeTimer = 0; return; }
  const due = armed.filter(c => now >= c.limitResume.resetsAt);
  if (!due.length) return;
  const latest = Math.max(...due.map(c => c.limitResume.resetsAt));
  if (usage.fetchedAt < latest || now - usage.fetchedAt > USAGE_EVERY_MS) await refreshUsage();
  // Unread (an error): tried again on a later tick, until the reset is long past and it goes anyway.
  if (usage.fetchedAt < latest && now - latest < LIMIT_RESUME_BLIND_MS) return;
  const still = usage.fetchedAt < latest ? 0 : usageResetAt();
  for (const cell of due) {
    if (!cell.limitResume || !app.cells.includes(cell) || cell.closing || Date.now() < cell.limitResume.resetsAt) continue;
    if (still) { cell.limitResume.resetsAt = still; cell.drawLimitResume(); continue; }
    if (cell.status === 'running' || cell.pending.size || cell.spawning) continue; // busy; the next tick sends it
    cell.setLimitResume(false); // before submit, which can wait: an overlapping tick must not send it twice
    cell.notice('Usage is back: continuing.');
    cell.submit(LIMIT_RESUME_PROMPT);
  }
}

/** A finished turn changes usage; asks the session that just finished, a few seconds later. */
function scheduleUsageRefresh(cell) {
  clearTimeout(usage.soon);
  usage.soon = setTimeout(() => refreshUsage(cell), 3000);
}

function scheduleNextUsage() {
  clearTimeout(usage.timer);
  const anyRunning = app.cells.some(c => c.proc != null && !c.procOnApi); // one refreshUsage can ask without a probe
  usage.timer = setTimeout(() => {
    // Starting a probe for a window nobody is looking at is waste; catch up when it is shown.
    if (document.hidden && !app.cells.some(c => c.proc != null)) return;
    refreshUsage();
  }, anyRunning ? USAGE_EVERY_MS : USAGE_PROBE_EVERY_MS);
}

document.addEventListener('visibilitychange', () => {
  document.documentElement.classList.toggle('doc-hidden', document.hidden); // pauses the waiting view's animation
  if (!document.hidden && Date.now() - usage.fetchedAt > USAGE_STALE_MS) refreshUsage();
});

function untilText(ms) {
  const mins = Math.max(0, Math.round((ms - Date.now()) / 60000));
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ${mins % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

function resetText(ms) {
  const d = new Date(Math.round(ms / 60000) * 60000); // resets land a few ms either side of the minute
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const sameDay = d.toDateString() === new Date().toDateString();
  return `Resets in ${untilText(ms)} · ${sameDay ? time : `${d.toLocaleDateString([], { weekday: 'short' })} ${time}`}`;
}

/** The limit the usage button shows: the 5-hour window, or the weekly one on plans with no 5-hour limit (20x, Ultra). */
function primaryUsageRow() {
  const rows = (usage.data && usage.data.rows) || [];
  return rows.find(r => r.key === 'five_hour') || rows.find(r => r.key === 'seven_day') || null;
}

function renderUsage() {
  const main = primaryUsageRow();
  const weeklyOnly = !!main && main.key === 'seven_day';
  const text = usagePill.querySelector('.usage-text');
  usagePill.classList.toggle('empty', !main);
  usagePill.classList.toggle('loading', !!usage.loading);
  if (main) {
    // A window that has already reset shows 0% until the next refresh brings the new numbers.
    const expired = main.resetsAt && main.resetsAt < Date.now();
    const percent = expired ? 0 : main.percent;
    const label = weeklyOnly ? `Week ${percent}%` : `${percent}%`;
    text.textContent = expired || !main.resetsAt ? label : `${label} · ${untilText(main.resetsAt)}`;
    usagePill.style.background = heatCss(percent);
    usagePill.style.color = heatText(percent);
  } else {
    text.textContent = usage.error ? 'Usage unavailable' : '…';
    usagePill.style.background = '';
    usagePill.style.color = '';
  }
  // The weekly limit as a thin bar along the bottom, on the pill's colour scale.
  const week = usage.data && usage.data.rows.find(r => r.key === 'seven_day');
  const weekBar = usagePill.querySelector('.usage-week');
  const showWeek = !!(main && !weeklyOnly && week && app.settings.weeklyBar);
  weekBar.classList.toggle('hidden', !showWeek);
  if (showWeek) {
    const percent = week.resetsAt && week.resetsAt < Date.now() ? 0 : week.percent;
    weekBar.firstElementChild.style.width = `${Math.min(100, percent)}%`;
    weekBar.firstElementChild.style.backgroundColor = heatCss(percent);
    usagePill.title = `Plan usage · weekly ${percent}%`;
  } else {
    usagePill.title = weeklyOnly ? 'Plan usage · weekly limit (this plan has no 5-hour limit)' : 'Plan usage';
  }
  if (!usagePop.classList.contains('hidden')) renderUsagePop();
}

function renderUsagePop() {
  const parts = [h('div', { class: 'usage-head' },
    h('span', { text: 'Plan usage' }),
    usage.data && usage.data.plan ? h('span', { class: 'usage-plan', text: usage.data.plan }) : null)];
  if (usage.data && !usage.data.rows.length) {
    parts.push(h('div', { class: 'usage-note', text: usage.data.available ? 'No limits reported.' : 'Usage limits are not available for this account.' }));
  }
  for (const row of (usage.data && usage.data.rows) || []) {
    const expired = row.resetsAt && row.resetsAt < Date.now();
    const percent = expired ? 0 : row.percent;
    parts.push(h('div', { class: 'usage-row' },
      h('div', { class: 'usage-line' }, h('span', { text: row.label }), h('span', { class: 'usage-pct', text: `${percent}%` })),
      h('div', { class: 'usage-bar' }, h('span', { style: `width:${Math.min(100, percent)}%;background:${heatCss(percent)}` })),
      row.resetsAt ? h('div', { class: 'usage-reset', text: expired ? 'Reset; refreshing…' : resetText(row.resetsAt) }) : null));
  }
  // Credits with something left, then what sessions spent on HQ's API key in this run.
  const credits = (usage.data && usage.data.credits) || [];
  const apiSpent = app.cells.reduce((sum, c) => sum + (c.cost.apiUsd || 0), 0);
  if (credits.length) parts.push(h('div', { class: 'usage-head usage-credits-head' }, h('span', { text: 'Credits' })));
  for (const c of credits) {
    const usedPct = c.limit ? Math.round(100 * (1 - c.left / c.limit)) : null;
    parts.push(h('div', { class: 'usage-row' },
      h('div', { class: 'usage-line' }, h('span', { text: c.label }),
        h('span', { class: 'usage-pct', text: `${formatCost(c.left)} left${c.limit ? ` of ${formatCost(c.limit)}` : ''}` })),
      usedPct != null ? h('div', { class: 'usage-bar' }, h('span', { style: `width:${Math.max(0, Math.min(100, usedPct))}%;background:${heatCss(usedPct)}` })) : null,
      c.resetsAt ? h('div', { class: 'usage-reset', text: c.resetsAt < Date.now() ? 'Reset' : resetText(c.resetsAt) }) : null));
  }
  if (SHOW_API_BALANCE && (app.apiKeyHint || apiSpent > 0 || app.settings.apiCreditLeft != null || app.settings.apiCreditExpires)) {
    const left = app.settings.apiCreditLeft;
    const expires = app.settings.apiCreditExpires ? new Date(`${app.settings.apiCreditExpires}T23:59:59Z`).getTime() : null;
    const days = expires ? Math.ceil((expires - Date.now()) / 86400000) : null;
    const gone = expires != null && days <= 0;
    parts.push(h('div', { class: 'usage-head usage-credits-head' }, h('span', { text: 'API key' }), app.apiKeyHint ? h('span', { class: 'usage-plan', text: app.apiKeyHint }) : null));
    parts.push(h('div', { class: 'usage-row' },
      h('div', { class: 'usage-line' }, h('span', { text: 'Balance' }),
        h('span', { class: 'usage-pct', text: left == null ? 'not set' : formatCost(left) })),
      h('div', { class: 'usage-reset', text: expires == null ? 'Expiry not set' : gone ? `Expired ${app.settings.apiCreditExpires}` : `Expires ${app.settings.apiCreditExpires} (${days} day${days === 1 ? '' : 's'})` }),
      left == null && expires == null ? h('div', { class: 'usage-reset', text: 'Type them in under Settings > Sessions: the Console has no balance API.' }) : null,
      apiSpent > 0 ? h('div', { class: 'usage-reset', text: `${formatCost(apiSpent)} spent in this HQ run, as Claude Code reports it.` }) : null));
  }
  if (usage.error) parts.push(h('div', { class: 'usage-note error', text: usage.error }));
  const updated = usage.loading ? 'Updating…' : usage.fetchedAt ? `Updated ${timeAgo(usage.fetchedAt)}` : '';
  parts.push(h('div', { class: 'usage-foot', text: `${updated}${updated ? ' · ' : ''}click to refresh` }));
  usagePop.replaceChildren(...parts);
  const r = usagePill.getBoundingClientRect();
  usagePop.style.top = `${r.bottom + 6}px`;
  usagePop.style.left = `${Math.max(8, Math.min(r.right - usagePop.offsetWidth, window.innerWidth - usagePop.offsetWidth - 8))}px`;
}

let usageHideTimer = null;
function showUsagePop() {
  clearTimeout(usageHideTimer);
  usagePop.classList.remove('hidden');
  renderUsagePop();
  if (Date.now() - usage.fetchedAt > USAGE_STALE_MS) refreshUsage();
}
function hideUsagePop() {
  clearTimeout(usageHideTimer);
  usageHideTimer = setTimeout(() => usagePop.classList.add('hidden'), 200);
}
usagePill.addEventListener('mouseenter', showUsagePop);
usagePill.addEventListener('mouseleave', hideUsagePop);
usagePill.addEventListener('focus', showUsagePop);
usagePill.addEventListener('blur', hideUsagePop);
usagePop.addEventListener('mouseenter', () => clearTimeout(usageHideTimer));
usagePop.addEventListener('mouseleave', hideUsagePop);
usagePill.addEventListener('click', () => refreshUsage());
// Keeps the countdown current, and fetches fresh numbers once the shown window resets.
setInterval(() => {
  const main = primaryUsageRow();
  if (main && main.resetsAt && main.resetsAt < Date.now() && Date.now() - usage.fetchedAt > 60000) refreshUsage();
  else renderUsage();
}, 30000);

// ======================================================================================
// Token usage: where the tokens went, by session, folder and model
// ======================================================================================

// Read from the usage Claude Code writes into its transcripts and from Hermes' own history
// (usage.rs), so looking costs no tokens. The backend keeps what it read, and only reads a file again once it has changed.
const tokensPanel = $('#tokens');
const tokensBody = $('#tokens-body');
const TOKEN_VIEWS = [['sessions', 'Sessions'], ['folders', 'Folders'], ['models', 'Models']];
const HOUR_MS = 3600 * 1000;
// `sessions` is usage_report's reply for `range`; `seq` drops a reply that a newer request overtook.
// `folder` narrows everything to one folder, picked in the Folders view.
const tokens = { range: '7', view: 'sessions', folder: '', sessions: null, loading: false, error: null, seq: 0 };

function openTokens() {
  closePicker();
  closeResumer();
  closeSettings();
  closeMenu();
  tokensPanel.classList.remove('hidden');
  loadTokens();
}

function closeTokens() {
  tokensPanel.classList.add('hidden');
}

/** Local midnight at the start of the range (ms), or null for all of it. */
function tokensSince(range) {
  if (range === 'all') return null;
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  if (range !== 'today') d.setDate(d.getDate() - (Number(range) - 1));
  return d.getTime();
}

async function loadTokens() {
  const seq = ++tokens.seq;
  tokens.loading = true;
  tokens.error = null;
  renderTokens();
  let sessions = null;
  let error = null;
  try {
    sessions = await invoke('usage_report', { sinceMs: tokensSince(tokens.range) });
  } catch (err) {
    error = String(err);
  }
  if (seq !== tokens.seq) return;
  if (sessions) tokens.sessions = sessions;
  tokens.error = error;
  tokens.loading = false;
  renderTokens();
}

/** Adds up rows of usage. Rows on a model without a known price add tokens but no cost. */
function tokenTotals(rows) {
  const t = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, cost: 0, subCost: 0, unpriced: 0, requests: 0 };
  for (const r of rows) {
    t.input += r.input;
    t.output += r.output;
    t.cacheWrite += r.cacheWrite;
    t.cacheRead += r.cacheRead;
    t.requests += r.requests;
    if (r.cost == null) t.unpriced += r.input + r.output + r.cacheWrite + r.cacheRead;
    else {
      t.cost += r.cost;
      if (r.sub) t.subCost += r.cost;
    }
  }
  t.tokens = t.input + t.output + t.cacheWrite + t.cacheRead;
  return t;
}

/** The sessions shown: those in the picked folder, or all of them. */
function tokenSessions() {
  const all = tokens.sessions || [];
  return tokens.folder ? all.filter(s => s.cwd && projectKey(s.cwd) === projectKey(tokens.folder)) : all;
}

/** One line per session, folder or model, biggest first: { key, name, path, title, rows, open }. */
function tokenGroups(sessions) {
  const groups = new Map();
  const group = (key, make) => groups.get(key) || groups.set(key, { key, rows: [], sessions: new Set(), ...make() }).get(key);
  for (const s of sessions) {
    if (tokens.view === 'models') {
      for (const r of s.rows) {
        const g = group(r.model, () => ({ name: r.model }));
        g.rows.push(r);
        g.sessions.add(s.sessionId);
      }
      continue;
    }
    const folder = tokens.view === 'folders';
    const g = group(folder ? projectKey(s.cwd || '') : s.sessionId, () => folder
      ? { name: baseName(s.cwd || '') || s.cwd || '(unknown folder)', title: s.cwd || '', cwd: s.cwd, open: s.cwd ? () => setTokensFolder(s.cwd) : null }
      : { name: s.title || '(no title)', title: `${s.cwd || ''}\n${s.sessionId}`, cwd: s.cwd, modifiedMs: s.modifiedMs, agent: s.agent,
          // Resuming is Claude's; a Hermes session's id is Hermes' own.
          open: s.cwd && s.agent !== 'hermes' ? () => { closeTokens(); resumeSession({ sessionId: s.sessionId, cwd: s.cwd, title: s.title, modifiedMs: s.modifiedMs }); } : null });
    for (const row of s.rows) g.rows.push(row);
    g.sessions.add(s.sessionId);
  }
  const list = [...groups.values()].map(g => ({ ...g, totals: tokenTotals(g.rows) }));
  return list.sort((a, b) => b.totals.cost - a.totals.cost || b.totals.tokens - a.totals.tokens);
}

/** 12%, or <1% for a share too small to round up to one. */
function percentText(p) {
  return p >= 1 || !p ? `${Math.round(p)}%` : '<1%';
}

function setTokensFolder(folder) {
  tokens.folder = folder;
  if (folder) tokens.view = 'sessions';
  renderTokens();
}

/**
 * The bars over the range: an hour each for today, a day each up to two months, else a month each.
 * Each bar is the cost, or the tokens when nothing in the range has a price.
 */
function tokenChart(sessions, byCost) {
  const rows = sessions.flatMap(s => s.rows);
  if (!rows.length) return null;
  const now = new Date();
  // All time starts at the first usage anywhere, so picking a folder keeps the same bars.
  const firstAt = (tokens.sessions || sessions).reduce((min, s) => s.rows.reduce((at, r) => Math.min(at, r.at), min), Infinity);
  const first = new Date(tokensSince(tokens.range) ?? firstAt);
  let unit = tokens.range === 'today' ? 'hour' : 'day';
  if (unit === 'day' && now - first > 62 * 24 * HOUR_MS) unit = 'month';
  const start = d => {
    const x = new Date(d);
    if (unit === 'hour') x.setMinutes(0, 0, 0);
    else x.setHours(0, 0, 0, 0);
    if (unit === 'month') x.setDate(1);
    return x;
  };
  const step = d => {
    const x = new Date(d);
    if (unit === 'hour') x.setHours(x.getHours() + 1);
    else if (unit === 'day') x.setDate(x.getDate() + 1);
    else x.setMonth(x.getMonth() + 1);
    return x;
  };
  const bars = [];
  const index = new Map();
  for (let d = start(first); d <= now; d = step(d)) {
    index.set(d.getTime(), bars.length);
    bars.push({ at: d, cost: 0, tokens: 0 });
  }
  for (const r of rows) {
    const bar = bars[index.get(start(r.at).getTime())];
    if (!bar) continue;
    bar.cost += r.cost || 0;
    bar.tokens += r.input + r.output + r.cacheWrite + r.cacheRead;
  }
  const value = b => (byCost ? b.cost : b.tokens);
  const max = Math.max(...bars.map(value)) || 1;
  const label = d => (unit === 'hour' ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : unit === 'day' ? d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })
      : d.toLocaleDateString([], { year: 'numeric', month: 'long' }));
  return h('div', { class: 'tk-chart', 'aria-hidden': 'true' }, bars.map(b => h('span', {
    class: value(b) ? null : 'zero',
    style: `height:${Math.max(2, Math.round((value(b) / max) * 100))}%`,
    title: `${label(b.at)} · ${formatCost(b.cost)} · ${formatTokens(b.tokens)} tokens`,
  })));
}

function renderTokens() {
  for (const b of $('#tokens-range').querySelectorAll('button')) b.classList.toggle('on', b.dataset.range === tokens.range);
  $('#tokens-refresh').classList.toggle('spin', tokens.loading);
  const parts = [];
  if (tokens.error) parts.push(h('div', { class: 'usage-note error', text: tokens.error }));
  if (!tokens.sessions) {
    parts.push(h('div', { class: 'session-empty', text: tokens.loading ? 'Reading transcripts…' : 'No usage found.' }));
    tokensBody.replaceChildren(...parts);
    return;
  }
  const sessions = tokenSessions();
  const all = tokenTotals(sessions.flatMap(s => s.rows));
  const byCost = all.cost > 0;
  const count = n => `${n} session${n === 1 ? '' : 's'}`;
  parts.push(h('div', { class: 'tk-summary' },
    h('span', { class: 'tk-cost', text: byCost ? formatCost(all.cost) : formatTokens(all.tokens), title: 'At API list prices' }),
    h('span', { class: 'tk-sub', text: [byCost ? `${formatTokens(all.tokens)} tokens` : 'tokens', `${all.requests} requests`, count(sessions.length)].join(' · ') }),
    tokens.loading ? h('span', { class: 'tk-sub', text: 'Updating…' }) : null));
  parts.push(h('div', { class: 'tk-kinds', text: [
    `Input ${formatTokens(all.input)}`, `Output ${formatTokens(all.output)}`,
    `Cache write ${formatTokens(all.cacheWrite)}`, `Cache read ${formatTokens(all.cacheRead)}`,
    all.subCost ? `Subagents ${formatCost(all.subCost)} (${percentText((all.subCost / all.cost) * 100)})` : null,
    all.unpriced ? `${formatTokens(all.unpriced)} tokens on models without a known price` : null,
  ].filter(Boolean).join(' · ') }));
  parts.push(tokenChart(sessions, byCost));

  const views = h('div', { class: 'filters' }, TOKEN_VIEWS.map(([view, label]) => h('button', {
    class: tokens.view === view ? 'on' : null, text: label, onclick: () => { tokens.view = view; renderTokens(); },
  })));
  if (tokens.folder) {
    views.append(h('button', { class: 'tk-folder on', title: `${tokens.folder}\nShow every folder`, onclick: () => setTokensFolder('') },
      `${baseName(tokens.folder) || tokens.folder} `, icon('close')));
  }
  parts.push(views);

  const groups = tokenGroups(sessions);
  const total = byCost ? all.cost : all.tokens;
  const rows = [h('div', { class: 'tk-row tk-head' }, h('span', { text: TOKEN_VIEWS.find(([v]) => v === tokens.view)[1] }),
    h('span', { class: 'tk-num', text: 'Tokens' }), h('span', { class: 'tk-num', text: 'Cost' }), h('span', { class: 'tk-num', text: byCost ? '% of cost' : '% of tokens' }))];
  for (const g of groups) {
    const t = g.totals;
    const share = total ? ((byCost ? t.cost : t.tokens) / total) * 100 : 0;
    const path = tokens.view === 'sessions' ? [baseName(g.cwd || ''), g.modifiedMs ? timeAgo(g.modifiedMs) : null].filter(Boolean).join(' · ')
      : tokens.view === 'folders' ? `${g.cwd || ''} · ${count(g.sessions.size)}`
        : `${t.requests} requests · ${count(g.sessions.size)}`;
    const breakdown = `Input ${formatTokens(t.input)} · Output ${formatTokens(t.output)} · Cache write ${formatTokens(t.cacheWrite)} · Cache read ${formatTokens(t.cacheRead)}`
      + (t.subCost ? `\nSubagents ${formatCost(t.subCost)}` : '');
    const row = h(g.open ? 'button' : 'div', { class: `tk-row${g.open ? '' : ' static'}`, title: `${g.title ? `${g.title}\n` : ''}${breakdown}`, onclick: g.open },
      h('span', { class: 'tk-name' }, h('span', { class: 'name', text: g.name }),
        h('span', { class: 'path' }, g.agent === 'hermes' ? h('span', { class: 'agent-tag', text: 'Hermes', title: 'Hermes Agent session', style: 'margin-right:6px' }) : null, path)),
      h('span', { class: 'tk-num', text: formatTokens(t.tokens) }),
      h('span', { class: 'tk-num cost', text: t.unpriced && !t.cost ? '—' : formatCost(t.cost) }),
      h('span', { class: 'tk-share' }, h('span', { class: 'bar' }, h('span', { style: `width:${Math.min(100, share)}%` })),
        h('span', { class: 'pct', text: percentText(share) })));
    if (g.cwd) row.style.setProperty('--proj', projectColor(g.cwd));
    rows.push(row);
  }
  if (!groups.length) rows.push(h('div', { class: 'session-empty', text: tokens.loading ? 'Reading transcripts…' : 'No usage in this period.' }));
  parts.push(h('div', { class: 'tk-list' }, rows));
  parts.push(h('div', { class: 'usage-foot', text: 'Estimated at API list prices from the Claude Code transcripts and the Hermes Agent history on this computer; '
    + 'a Pro or Max plan is not billed these amounts. Hermes counts a session by the day it was last used, and models without '
    + 'a known price use the cost Hermes recorded. Requests Claude Code keeps out of its transcripts, and Codex cells, '
    + 'are not counted. Reading them costs no tokens.' }));
  tokensBody.replaceChildren(...parts);
}

$('#tokens-range').addEventListener('click', e => {
  const range = e.target.closest('button') && e.target.closest('button').dataset.range;
  if (!range || range === tokens.range) return;
  tokens.range = range;
  tokens.sessions = null; // another range is another set of rows; the old one would mislead while it loads
  loadTokens();
});
$('#tokens-refresh').addEventListener('click', () => loadTokens());
tokensPanel.addEventListener('keydown', e => {
  if (e.key === 'Escape') { e.stopPropagation(); closeTokens(); }
});
document.addEventListener('mousedown', e => {
  if (!tokensPanel.classList.contains('hidden') && !tokensPanel.contains(e.target) && !e.target.closest('#tokens-btn')) closeTokens();
});
$('#tokens-btn').addEventListener('click', () => (tokensPanel.classList.contains('hidden') ? openTokens() : closeTokens()));
$('#layout-btn').addEventListener('click', e => { e.stopPropagation(); openMenu(e.currentTarget, null, buildLayoutMenu); });

// ======================================================================================
// Settings: what used to be environment variables, plus the theme and notifications
// ======================================================================================

const settingsPanel = $('#settings');

// Built-in themes. Auto follows Windows between Dark and Light; the others set every colour.
const THEMES = [['auto', 'Auto'], ['dark', 'Dark'], ['light', 'Light'], ['midnight', 'Midnight'], ['nord', 'Nord'],
  ['dracula', 'Dracula'], ['solarized', 'Solarized dark'], ['forest', 'Forest'], ['paper', 'Paper (light)'], ['rose', 'Rosé (light)']];
// The colours that can be changed on top of a theme: [CSS variable, label].
const CUSTOM_COLORS = [['--accent', 'Accent'], ['--link', 'Links'], ['--claude', 'Claude (busy line)'], ['--md-strong', 'Bold'],
  ['--md-em', 'Italic'], ['--md-code', 'Inline code'], ['--md-h1', 'Heading 1'], ['--md-h2', 'Headings 2+'], ['--md-marker', 'List markers'],
  ['--hl-keyword', 'Code: keywords'], ['--hl-string', 'Code: strings'], ['--hl-function', 'Code: functions'], ['--hl-comment', 'Code: comments']];
// The cell header's buttons that can be hidden: [class, label].
const HEAD_BUTTONS = [['act-afk', 'AFK'], ['act-handoff', 'Handoff'], ['act-detail', 'Detail level'], ['act-progress', 'Progress'], ['act-waiting', 'Waiting mode'], ['act-catchup', 'Catch-up mode'], ['act-code', 'VS Code'],
  ['act-terminal', 'Terminal'], ['act-reveal', FILE_MANAGER], ['act-group', 'Group'], ['act-orch', 'Orchestrator column'], ['act-popout', 'Pop out'], ['act-collapse', 'Collapse'], ['act-max', 'Maximize'], ['act-close', 'Close']];
const DEFAULT_PINNED = ['act-detail', 'act-waiting', 'act-catchup', 'act-progress', 'act-orch', 'act-collapse', 'act-close'];
// Pinned once on boards saved before they were pinned by default; unpinning one afterwards sticks.
const ALWAYS_PINNED_ONCE = ['act-detail', 'act-waiting'];
/** Buttons a collapsed cell hides (style.css, .cell.collapsed); its "…" menu leaves them out too. */
const COLLAPSED_HIDES = ['act-detail', 'act-handoff', 'act-progress', 'act-waiting', 'act-catchup', 'act-code', 'act-reveal', 'act-orch', 'act-max'];
/** The header's window buttons: "…" sits just before the first of them. */
const WINDOW_BUTTONS = ['act-popout', 'act-collapse', 'act-max', 'act-close'];
const HEX = /^#[0-9a-f]{6}$/i;
const DEFAULT_MAX_AGENTS = 2;
const MAX_AGENTS_CAP = 50;
const lightQuery = window.matchMedia('(prefers-color-scheme: light)');

/** Keeps known keys with the right types, so a hand-edited board.json cannot break the app. */
function sanitizeSettings(x) {
  const v = x && typeof x === 'object' ? x : {};
  const colors = {};
  for (const [theme, set] of Object.entries(v.colors && typeof v.colors === 'object' ? v.colors : {})) {
    if (!THEMES.some(([t]) => t === theme) || !set || typeof set !== 'object') continue;
    const kept = Object.fromEntries(CUSTOM_COLORS.map(([name]) => [name, set[name]]).filter(([, c]) => typeof c === 'string' && HEX.test(c)));
    if (Object.keys(kept).length) colors[theme] = kept;
  }
  return {
    theme: THEMES.some(([t]) => t === v.theme) ? v.theme : 'auto',
    notify: v.notify !== false,
    sound: v.sound !== false,
    autoUpdate: v.autoUpdate !== false,
    autoTasks: v.autoTasks !== false, // read when a session starts: Claude or Hermes is asked to keep a task list (Codex plans on its own)
    // The most subagents one Claude session runs at once; 0 is no limit.
    maxAgents: Number.isInteger(v.maxAgents) && v.maxAgents >= 0 && v.maxAgents <= MAX_AGENTS_CAP ? v.maxAgents : DEFAULT_MAX_AGENTS,
    claudePath: typeof v.claudePath === 'string' ? v.claudePath.trim().slice(0, 500) : '',
    codexPath: typeof v.codexPath === 'string' ? v.codexPath.trim().slice(0, 500) : '',
    autoCopy: v.autoCopy !== false,
    weeklyBar: v.weeklyBar !== false,
    // The API key's credit balance and expiry, typed in from the Console (no API reports them).
    apiCreditLeft: Number.isFinite(v.apiCreditLeft) && v.apiCreditLeft >= 0 ? v.apiCreditLeft : null,
    apiCreditExpires: typeof v.apiCreditExpires === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v.apiCreditExpires) ? v.apiCreditExpires : '',
    // The eye button's level new sessions start at: 1 everything, 2 no tool calls, 3 replies only.
    defaultDetail: [1, 2, 3].includes(v.defaultDetail) ? v.defaultDetail : 2,
    // How the header buttons show: always, fading in as the pointer nears, or only while the header is hovered.
    buttonReveal: ['always', 'near', 'hover'].includes(v.buttonReveal) ? v.buttonReveal : v.fadeButtons === true ? 'near' : 'always',
    // The buttons shown in the header; the rest live in its "…" menu.
    pinnedButtons: HEAD_BUTTONS.map(([b]) => b).filter(b => (Array.isArray(v.pinnedButtons) ? v.pinnedButtons : DEFAULT_PINNED).includes(b)
      || (v.pinsMigrated !== true && ALWAYS_PINNED_ONCE.includes(b))
      || (v.catchupPinned !== true && b === 'act-catchup')), // new in 0.48: shown once on boards saved before it; unpinning it sticks
    pinsMigrated: true,
    catchupPinned: true,
    catchUpStyle: v.catchUpStyle === 'new' ? 'new' : 'focus', // catch-up mode: the focus band, or only new messages lit (catchup.js)
    // The header buttons' order, dragged into place in any cell and shared by all; unknown names dropped, new buttons appended.
    buttonOrder: [...new Set([...(Array.isArray(v.buttonOrder) ? v.buttonOrder : []), ...HEAD_BUTTONS.map(([b]) => b)])]
      .filter(b => HEAD_BUTTONS.some(([k]) => k === b)),
    colors,
    waitNudge: v.waitNudge !== false, // offer waiting mode on a long turn (Cell.checkWaitNudge)
    waitNudgeNo: Number.isInteger(v.waitNudgeNo) && v.waitNudgeNo >= 0 ? v.waitNudgeNo : 0, // "No"s in a row
    developer: v.developer === true, // the Developer tab, shown only after the unlock code (DEV_CODE)
    mcp: v.mcp !== false, // HQ's MCP server for new sessions (mcp.js)
    mcpSpawn: v.mcpSpawn !== false, // agents may start sessions
    mcpExternal: v.mcpExternal === true, // installed machine-wide: agents outside HQ may call the tools too
    // The most sessions started by agents that are open at once.
    // How sessions an agent starts open: 'full' like any other, or 'dock' (collapsed, into the starter's tray while the
    // starter is open, else the dock). Boards saved with the old 'small' (half size) dock them.
    childCells: v.childCells === 'full' ? 'full' : 'dock',
    mcpMaxSpawned: Number.isInteger(v.mcpMaxSpawned) && v.mcpMaxSpawned >= 0 && v.mcpMaxSpawned <= MCP_MAX_SPAWNED_CAP ? v.mcpMaxSpawned : MCP_DEFAULT_MAX_SPAWNED,
  };
}
app.settings = sanitizeSettings(null);

/** The theme in force: Auto resolves to Dark or Light. Custom colours are kept per resolved theme. */
function activeTheme() {
  const { theme } = app.settings;
  return theme === 'auto' ? (lightQuery.matches ? 'light' : 'dark') : theme;
}

function applySettings() {
  applyAppearance();
  invoke('set_claude_path', { path: app.settings.claudePath || null }).catch(() => {}); // the backend uses it for every claude it starts
  if (codexAvailable()) invoke('set_codex_path', { path: app.settings.codexPath || null }).catch(() => {});
}

/** Theme, custom colours, hidden header buttons and the fade. Cheap, so a colour picker can call it while it is dragged. */
function applyAppearance() {
  const root = document.documentElement;
  const { theme, colors, pinnedButtons, buttonOrder, buttonReveal } = app.settings;
  if (theme === 'auto') delete root.dataset.theme;
  else root.dataset.theme = theme;
  const custom = colors[activeTheme()] || {};
  for (const [name] of CUSTOM_COLORS) {
    if (custom[name]) root.style.setProperty(name, custom[name]);
    else root.style.removeProperty(name);
  }
  // A custom accent has no hover shade of its own; the same colour beats the theme's unrelated one.
  if (custom['--accent']) root.style.setProperty('--accent-hover', custom['--accent']);
  else root.style.removeProperty('--accent-hover');
  let style = document.getElementById('appearance-style');
  if (!style) style = document.head.appendChild(h('style', { id: 'appearance-style' }));
  // CSS order places the buttons, so every cell follows a drag or a pin without touching its DOM.
  // Buttons take odd places; "…" takes the even one before the first window button.
  const shown = buttonOrder.filter(b => pinnedButtons.includes(b));
  const firstWindow = shown.findIndex(b => WINDOW_BUTTONS.includes(b));
  style.textContent = [...buttonOrder.filter(b => !pinnedButtons.includes(b)).map(b => `.cell-head > .${b} { display: none; }`),
    ...shown.map((b, i) => `.cell-head > .${b} { order: ${2 * i + 1}; }`),
    `.cell-head > .act-more { order: ${2 * (firstWindow < 0 ? shown.length : firstWindow)}; }`].join('\n');
  document.body.classList.toggle('fade-buttons', buttonReveal === 'near');
  document.body.classList.toggle('hover-buttons', buttonReveal === 'hover');
  if (buttonReveal !== 'near') clearButtonFade();
  syncPopoutLook();
  renderUsage();
}
lightQuery.addEventListener('change', () => { if (app.settings.theme === 'auto') { applyAppearance(); if (!settingsPanel.classList.contains('hidden')) renderSettings(); } });

/**
 * Lets a header button be dragged along the header to a new place. The order is a setting, so
 * the move shows in every cell at once (applyAppearance turns it into CSS order).
 */
function wireButtonDrag(head) {
  const TYPE = 'application/x-hq-button';
  const nameOf = btn => HEAD_BUTTONS.map(([b]) => b).find(b => btn.classList.contains(b));
  let marked = null;
  const unmark = () => { if (marked) marked.classList.remove('drop-before', 'drop-after', 'drop-into'); marked = null; };
  // The button under the pointer, and whether the drop lands after it (its right half).
  const spot = e => {
    const btn = e.target.closest && e.target.closest('.cell-head > .icon-btn');
    if (btn && btn.classList.contains('act-more')) return { btn, more: true };
    if (!btn || !nameOf(btn)) return null;
    const r = btn.getBoundingClientRect();
    return { btn, after: e.clientX > r.left + r.width / 2 };
  };
  for (const [b] of HEAD_BUTTONS) {
    const btn = head.querySelector(`:scope > .${b}`);
    if (!btn) continue;
    btn.draggable = true;
    btn.addEventListener('dragstart', e => {
      e.dataTransfer.setData(TYPE, b);
      e.dataTransfer.effectAllowed = 'move';
    });
    btn.addEventListener('dragend', unmark);
  }
  head.addEventListener('dragover', e => {
    if (!e.dataTransfer.types.includes(TYPE)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const s = spot(e);
    if (!s) return;
    if (marked !== s.btn) unmark();
    marked = s.btn;
    s.btn.classList.toggle('drop-before', !s.more && !s.after);
    s.btn.classList.toggle('drop-after', !s.more && s.after);
    s.btn.classList.toggle('drop-into', !!s.more);
  });
  head.addEventListener('dragleave', e => { if (!head.contains(e.relatedTarget)) unmark(); });
  head.addEventListener('drop', e => {
    const moved = e.dataTransfer.getData(TYPE);
    const s = spot(e);
    unmark();
    // The data can come from outside HQ, and the name ends up in a CSS rule: only a known button may move.
    if (!moved || !s || !HEAD_BUTTONS.some(([k]) => k === moved)) return;
    e.preventDefault();
    if (s.more) { changeSetting('pinnedButtons', app.settings.pinnedButtons.filter(b => b !== moved)); return; } // onto "…": put away
    const target = nameOf(s.btn);
    if (target === moved) return;
    const order = app.settings.buttonOrder.filter(b => b !== moved);
    order.splice(order.indexOf(target) + (s.after ? 1 : 0), 0, moved);
    changeSetting('buttonOrder', order);
  });
}

/** The header's "…" menu: every button that is not pinned to the header, in the dragged order. */
function buildMoreMenu(menuEl, cell) {
  const more = menuState.anchor;
  const { pinnedButtons, buttonOrder } = app.settings;
  // A pop-out shows its own pop-out button always (style.css) and has no board buttons (POPOUT_HIDES).
  const left = b => (cell.collapsed && COLLAPSED_HIDES.includes(b)) || (cell.win && (b === 'act-popout' || POPOUT_HIDES.includes(b)));
  const items = buttonOrder.filter(b => !pinnedButtons.includes(b) && !left(b)).map(b => {
    const btn = cell.el.querySelector(`.cell-head > .${b}`);
    const label = (HEAD_BUTTONS.find(([k]) => k === b) || [])[1] || b;
    const confirm = btn.classList.contains('confirm'); // Close on a busy cell asks for a second click
    const glyph = btn.firstElementChild ? btn.firstElementChild.cloneNode(true) : icon('circle-small');
    const pin = h('button', { class: 'icon-btn more-pin', title: `Pin ${label} to the header (all sessions)` }, icon('pin'));
    pin.addEventListener('click', e => {
      e.stopPropagation();
      changeSetting('pinnedButtons', [...pinnedButtons, b]);
      refreshMenu();
    });
    const item = h('div', { class: `menu-item more-item${btn.classList.contains('on') ? ' on' : ''}`, role: 'menuitem', tabindex: '0' },
      h('span', { class: 'more-glyph' }, glyph),
      h('span', { class: 'menu-main' }, h('span', { class: 'name', text: label }),
        confirm ? h('span', { class: 'desc error', text: btn.title }) : null),
      pin);
    const run = () => {
      btn.click(); // the hidden button keeps every handler, so the menu runs exactly what the header would
      if (menuState.anchor !== more) return; // it opened a menu of its own (AFK, VS Code), or closed the cell
      if (btn.classList.contains('confirm')) refreshMenu();
      else closeMenu();
    };
    item.addEventListener('click', run);
    item.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); run(); } });
    return item;
  });
  menuEl.append(h('div', { class: 'menu-title', text: 'More' }),
    ...(items.length ? items : [h('div', { class: 'menu-empty', text: 'Every button is pinned to the header.' })]));
  menuEl.append(h('div', { class: 'menu-title', text: 'This session' }),
    h('button', { class: 'menu-item', onclick: () => openMenu(cell.titleEl, cell, m => buildSessionMenu(m, cell)) },
      icon('settings-gear'), h('span', { class: 'menu-main' }, h('span', { class: 'name', text: 'Session settings…' }),
        h('span', { class: 'desc', text: 'Remote Control and more (or right-click the header)' }))));
}

/** Settings > Remote Control: new Claude sessions, and every open one not set on its own. */
function setGlobalRemote(on) {
  app.remoteDefault = on;
  saveState();
  for (const c of app.cells) {
    if (c.backend !== 'claude' || c.remoteOwn || !!c.remote === on) continue;
    if (on && c.procOnApi) continue; // a session on HQ's API key never turns it on by itself (autoEnableRemote)
    if (c.remoteState === 'failed') c.remoteState = 'off';
    c.setRemote(on);
  }
}

/**
 * The header's right-click menu: what this one session does differently from Settings: Remote Control.
 */
/** A menu item with a tick when `on`; picking it closes the menu and runs `run`. */
function menuCheck(on, name, desc, run, title) {
  return h('button', { class: `menu-item${on ? ' checked' : ''}`, title: title || '', onclick: () => { closeMenu(); run(); } },
    icon(on ? 'check' : 'blank'), h('span', { class: 'menu-main' }, h('span', { class: 'name', text: name }), desc ? h('span', { class: 'desc', text: desc }) : null));
}

function buildSessionMenu(menuEl, cell) {
  const check = menuCheck;
  menuEl.append(h('div', { class: 'menu-title', text: cell.displayTitle() || 'This session' }));
  // A window of its own, as dragging the header out of HQ's window does (popout.js).
  menuEl.append(h('button', { class: 'menu-item', onclick: () => { closeMenu(); togglePopout(cell); } },
    icon(cell.win ? 'screen-normal' : 'link-external'), h('span', { class: 'menu-main' },
      h('span', { class: 'name', text: cell.win ? "Put back in HQ's window" : 'Pop out into its own window' }),
      h('span', { class: 'desc', text: cell.win ? 'Or close its window' : "Or drag its header out of HQ's window" }))));
  // The whole board's sizes, here too so it is a right-click away (layout.js).
  if (app.cells.filter(c => !c.collapsed && !c.win).length > 1) {
    menuEl.append(h('button', { class: 'menu-item', onclick: () => { closeMenu(); evenSizes(); } },
      icon('split-horizontal'), h('span', { class: 'menu-main' },
        h('span', { class: 'name', text: 'Equal sizes' }),
        h('span', { class: 'desc', text: 'Give every open session the same size, keeping where it is' }))));
  }
  if (cell.remoteOffered()) {
    menuEl.append(h('div', { class: 'menu-title', text: 'Remote Control' }));
    cell.buildRemoteMenu(menuEl);
  }
  if (cell.backend === 'claude' || cell.backend === 'codex') {
    const on = !!app.deputy && app.deputy === cell.hqId;
    menuEl.append(h('div', { class: 'menu-title', text: 'Deputy' }),
      check(on, 'Answer prompts for me', on ? 'This session is your deputy' : "Other sessions' prompts come here after a minute", () => setDeputy(on ? null : cell),
        'This session answers the permissions, questions and plans that wait in your other sessions, once each, or leaves them for you. Works beside AFK. A session set to never go AFK is left to you.'));
  }
  // A broken Hermes cell: a new process on the same session (Cell.revive).
  if (cell.canRevive()) {
    menuEl.append(h('div', { class: 'menu-title', text: 'Hermes' }),
      h('button', { class: 'menu-item', onclick: () => { closeMenu(); cell.revive(); } }, icon('debug-restart'),
        h('span', { class: 'menu-main' }, h('span', { class: 'name', text: 'Revive session' }), h('span', { class: 'desc', text: 'Reconnect to Hermes; nothing is sent again' }))));
  }
}

function changeSetting(key, value) {
  app.settings = { ...app.settings, [key]: value };
  if (key === 'claudePath' || key === 'codexPath') applySettings();
  else applyAppearance();
  saveState();
}

/** One custom colour for the theme in force; null puts the theme's own back. */
function changeColor(name, value) {
  const theme = activeTheme();
  const set = { ...(app.settings.colors[theme] || {}) };
  if (value) set[name] = value;
  else delete set[name];
  const colors = { ...app.settings.colors, [theme]: set };
  if (!Object.keys(set).length) delete colors[theme];
  changeSetting('colors', colors);
}

/** The value a colour has now (custom or the theme's), as #rrggbb for a colour input. */
function currentColor(name) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  if (HEX.test(v)) return v.toLowerCase();
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(v);
  return short ? `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`.toLowerCase() : '#000000';
}

const PREVIEW_MARKDOWN = '## Heading\nSome **bold** text, some *italic*, `inline code` and a [link](https://claude.com).\n\n'
  + '- a list item\n- another\n\n```js\n// a comment\nfunction greet(name) {\n  return `Hello, ${name}`;\n}\n```';

let settingsTab = 'general';
let apiKeyError = null; // why the last key could not be saved, shown under the box

/** A saved key shows only its hint, with Remove; otherwise a box saves the key pasted in. The key never comes back from the backend. */
function apiKeyControl() {
  const error = apiKeyError ? h('div', { class: 'api-key-error', text: apiKeyError }) : null;
  if (app.apiKeyHint) {
    return h('div', { class: 'api-key' }, h('span', { class: 'api-key-hint', text: app.apiKeyHint }), h('button', { class: 'btn', text: 'Remove', onclick: () => saveApiKey(null) }), error);
  }
  const input = h('input', { type: 'password', placeholder: 'sk-ant-…', spellcheck: 'false', autocomplete: 'off' });
  input.addEventListener('change', () => { if (input.value.trim()) saveApiKey(input.value); });
  return h('div', { class: 'api-key' }, input, error);
}

async function saveApiKey(key) {
  try {
    app.apiKeyHint = await invoke('set_api_key', { key });
    apiKeyError = null;
  } catch (err) {
    apiKeyError = String(err);
  }
  for (const c of app.cells) {
    c.settleApiMode(); // a removed key ends every switch to it
    if (!app.apiKeyHint && c.apiKeyed && c.backend === 'claude') c.notice('The API key was removed from HQ, so this session runs on your plan from its next message.', true);
    c.renderApi();
  }
  if (!settingsPanel.classList.contains('hidden')) renderSettings();
}

/** Whether "Open in HQ" is on Explorer's folder menus; null where HQ cannot offer it (macOS, a dev build). */
const explorerMenu = { on: null, asked: false };
function loadExplorerMenu() {
  if (explorerMenu.asked) return;
  explorerMenu.asked = true;
  invoke('explorer_menu_status').then(on => {
    explorerMenu.on = typeof on === 'boolean' ? on : null;
    if (explorerMenu.on != null && !settingsPanel.classList.contains('hidden')) renderSettings();
  }).catch(() => {});
}
async function setExplorerMenu(on) {
  try {
    await invoke('set_explorer_menu', { on });
    explorerMenu.on = on;
  } catch (err) {
    console.warn('explorer menu', err);
    explorerMenu.asked = false; // ask again: the registry is the truth
  }
  if (!settingsPanel.classList.contains('hidden')) renderSettings();
}

function renderSettings() {
  loadExplorerMenu();
  const row = (name, desc, control) => h('div', { class: 'setting' }, h('div', { class: 'setting-main' }, h('span', { class: 'name', text: name }), desc ? h('span', { class: 'desc', text: desc }) : null), control);
  const toggle = (on, onChange) => {
    const sw = h('button', { class: `switch${on ? ' on' : ''}`, role: 'switch', 'aria-checked': String(on) });
    sw.addEventListener('click', () => { onChange(!on); renderSettings(); });
    return sw;
  };
  const select = (value, options, onChange) => {
    const el = h('select', null, options.map(([v, label]) => h('option', { value: v, text: label })));
    el.value = value;
    el.addEventListener('change', () => onChange(el.value));
    return el;
  };
  if (settingsTab === 'developer' && !app.settings.developer) settingsTab = 'general';
  const tabs = [['general', 'General'], ['appearance', 'Appearance'], ['deputy', 'Deputy'], ...(app.settings.developer ? [['developer', 'Developer']] : [])];
  settingsPanel.querySelector('#settings-tabs').replaceChildren(...tabs.map(([key, label]) => h('button', {
    class: `settings-tab${settingsTab === key ? ' on' : ''}`, role: 'tab', 'aria-selected': String(settingsTab === key), text: label,
    onclick: () => { settingsTab = key; renderSettings(); },
  })));
  const body = settingsPanel.querySelector('#settings-body');
  if (settingsTab === 'appearance') {
    body.replaceChildren(...renderAppearanceSettings(row, toggle, select));
    return;
  }
  if (settingsTab === 'deputy') {
    body.replaceChildren(...renderDeputySettings(row).filter(Boolean));
    return;
  }
  if (settingsTab === 'developer') {
    body.replaceChildren(IS_MAC
      ? row('Keep busy', 'Windows only.', null)
      : row('Keep busy', null, toggle(keepBusy, v => setKeepBusy(v))));
    return;
  }
  const path = h('input', { type: 'text', value: app.settings.claudePath, placeholder: 'claude', spellcheck: 'false' });
  path.addEventListener('change', () => changeSetting('claudePath', path.value.trim()));
  const codexPath = h('input', { type: 'text', value: app.settings.codexPath, placeholder: 'codex', spellcheck: 'false' });
  codexPath.addEventListener('change', () => changeSetting('codexPath', codexPath.value.trim()));
  const maxAgents = h('input', { type: 'number', min: '0', max: String(MAX_AGENTS_CAP), step: '1', value: String(app.settings.maxAgents) });
  maxAgents.addEventListener('change', () => {
    // A cleared box reads as '', which Number() would turn into 0 and so lift the limit.
    const raw = maxAgents.value.trim();
    const n = raw === '' ? NaN : Math.round(Number(raw));
    const v = Number.isFinite(n) ? Math.min(MAX_AGENTS_CAP, Math.max(0, n)) : DEFAULT_MAX_AGENTS;
    maxAgents.value = String(v);
    changeSetting('maxAgents', v);
  });
  const mcpMax = h('input', { type: 'number', min: '0', max: String(MCP_MAX_SPAWNED_CAP), step: '1', value: String(app.settings.mcpMaxSpawned) });
  mcpMax.addEventListener('change', () => {
    const raw = mcpMax.value.trim();
    const n = raw === '' ? NaN : Math.round(Number(raw));
    const v = Number.isFinite(n) ? Math.min(MCP_MAX_SPAWNED_CAP, Math.max(0, n)) : MCP_DEFAULT_MAX_SPAWNED;
    mcpMax.value = String(v);
    changeSetting('mcpMaxSpawned', v);
  });
  const models = modelList().map(m => [m.value, m.displayName || m.value]);
  body.replaceChildren(...[
    row('Notifications', `A notification when a turn finishes, or Claude needs you, while HQ is in the background.${IS_MAC ? ' Approval requests get Approve and Deny buttons.' : ''}`, toggle(app.settings.notify, v => changeSetting('notify', v))),
    IS_MAC && app.settings.notify ? row('Keep buttons on screen', 'Set HQ\'s notification style to Alerts: a banner hides Approve and Deny until you hover over it, then slides away.',
      h('button', { class: 'btn', text: 'Open Settings…', onclick: () => invoke('open_notification_settings').catch(err => console.warn('notification settings', err)) })) : null,
    row('Offer waiting mode', `When a turn has run ${WAIT_NUDGE_MS / 1000} seconds without you touching its session, a bar offers waiting mode. Turns itself off after ${WAIT_NUDGE_NOS} "No"s in a row.`,
      toggle(app.settings.waitNudge, v => { changeSetting('waitNudge', v); changeSetting('waitNudgeNo', 0); })),
    row('Catch-up mode', 'The catch-up button (an open eye) in a session\'s header. Focus band lights the messages a third of the way down the chat and fades the rest by distance, so scrolling moves the light. New only lights what came in since you last looked. Both mark where you left off.',
      select(app.settings.catchUpStyle, CATCHUP_STYLES, v => { changeSetting('catchUpStyle', v); for (const c of app.cells) if (c.catchUp) catchupApply(c); })),
    row('Sound for questions and approvals', 'A chime when a session asks you something or wants approval.', toggle(app.settings.sound, v => changeSetting('sound', v))),
    app.remoteAvailable !== false ? row('Remote Control', 'Continue Claude sessions from claude.ai/code or the Claude app. Applies to every session not set on its own; right-click a session\'s header to turn it off there.', toggle(!!app.remoteDefault, v => setGlobalRemote(v))) : null,
    row('Default model for new sessions', 'The same as picking a model in a session. HQ_MODEL still applies when none is picked.',
      select(app.defaults.model || 'default', models, v => rememberChoice({ model: v }))),
    row('Automatic task lists', 'Ask Claude and Hermes to keep a task list on multi-step work. Off saves a few tokens per long job.', toggle(app.settings.autoTasks, v => changeSetting('autoTasks', v))),
    row('Agents per session', 'The most subagents one Claude session runs at once, workflows included; more are refused until one finishes. For sessions started from now on. 0 is no limit.', maxAgents),
    row('HQ tools for sessions', 'Gives every session HQ\'s own MCP server (mcp__hq__*): it can list, start, message and wait for other sessions, share notes, claim files and schedule messages. Starting, messaging and stopping sessions still asks for permission like any other tool. For sessions started from now on.', toggle(app.settings.mcp, v => changeSetting('mcp', v))),
    app.settings.mcp ? row('Let agents start sessions', `A session can open new sessions (Claude, Codex or Hermes) as cells, up to ${MCP_MAX_DEPTH} levels deep. Like every session, they run without permission prompts.`, toggle(app.settings.mcpSpawn, v => changeSetting('mcpSpawn', v))) : null,
    app.settings.mcp && app.settings.mcpSpawn ? row('Sessions agents start', 'They join their starter\'s group and wear its project colour. Docked keeps them out of the way, as they rarely need you: they sit in a tray in their starter, where a question or permission one asks opens for you to answer without opening it. Opened from the tray, a session takes a full place in the grid.',
      select(app.settings.childCells, [['full', 'Full size'], ['dock', 'Docked']], v => changeSetting('childCells', v))) : null,
    app.settings.mcp && app.settings.mcpSpawn ? row('Sessions agents can open', 'The most sessions started by agents that can be open at once. Closing one makes room.', mcpMax) : null,
    app.settings.mcp ? row('HQ tools everywhere', 'Adds HQ\'s tools to every Claude Code, Codex and Hermes on this computer, so agents started in a terminal or an editor can see and start HQ sessions too while HQ is open. Agents pick it up the next time they start.', mcpInstallControl()) : null,
    row('API key for API credits', "A session that hits your plan's usage limit can carry on with this Claude Console key, from its limit card, until the plan's usage is back. A new Claude session can also run on it from its first message: click the key button next to its MCP button before sending. Max and Team plans' monthly API credits pay only for a key from the Console organization linked in claude.ai's billing settings; any other key is billed as usual. Kept in the system keychain (Credential Manager on Windows, Keychain on macOS), never in the board.", apiKeyControl()),
    explorerMenu.on != null ? row('Open in HQ in Explorer', 'Adds "Open in HQ" to Explorer\'s right-click menu on folders: it opens a new session there. Like any session a command line opens, AFK leaves it alone until you turn it on in it, and the deputy never answers for it.',
      toggle(explorerMenu.on, v => setExplorerMenu(v))) : null,
    row('Check for HQ updates automatically', 'The Check for updates button in the sessions list always works.', toggle(app.settings.autoUpdate, v => changeSetting('autoUpdate', v))),
    row('Claude command', 'Path to the claude program, for sessions started from now on. Empty uses HQ_CLAUDE, else claude on PATH.', path),
    codexAvailable() ? row('Codex command', 'Path to the codex program, for Codex sessions started from now on. Empty uses HQ_CODEX, else codex on PATH. HQ keeps Codex up to date while no Codex session runs.', codexPath) : null,
  ].filter(Boolean));
}

let mcpInstallReport = null; // what the last install or removal did, per agent
let mcpInstalling = false;

function mcpInstallControl() {
  const run = async install => {
    mcpInstalling = true;
    renderSettings();
    try {
      mcpInstallReport = await invoke('install_mcp_everywhere', { install });
      const done = mcpInstallReport.some(r => r.status === 'done');
      if (install && done) changeSetting('mcpExternal', true);
      if (!install) changeSetting('mcpExternal', false);
    } catch (err) {
      mcpInstallReport = [{ agent: 'HQ', status: 'failed', detail: String(err) }];
    }
    mcpInstalling = false;
    if (!settingsPanel.classList.contains('hidden')) renderSettings();
  };
  const buttons = h('div', { class: 'mcp-install-buttons' },
    h('button', { class: 'btn', disabled: mcpInstalling || undefined, text: mcpInstalling ? 'Working…' : app.settings.mcpExternal ? 'Reinstall' : 'Install', onclick: () => run(true) }),
    app.settings.mcpExternal ? h('button', { class: 'btn', disabled: mcpInstalling || undefined, text: 'Remove', onclick: () => run(false) }) : null);
  const report = (mcpInstallReport || []).map(r => h('div', { class: `mcp-install-line${r.status === 'failed' ? ' failed' : ''}`, text: `${r.agent}: ${r.status === 'done' ? '' : r.status + ' — '}${r.detail}` }));
  return h('div', { class: 'mcp-install' }, buttons, ...report);
}

function renderAppearanceSettings(row, toggle, select) {
  const theme = activeTheme();
  const custom = app.settings.colors[theme] || {};
  const preview = h('div', { class: 'md theme-preview' });
  renderMarkdown(preview, PREVIEW_MARKDOWN);
  // Colour inputs change the page as they are dragged and are never redrawn by it, so the picker stays open.
  const colorRow = ([name, label]) => {
    const input = h('input', { type: 'color', value: currentColor(name), title: label });
    input.addEventListener('input', () => changeColor(name, input.value.toLowerCase()));
    const reset = h('button', { class: 'icon-btn', title: 'Back to the theme\'s colour', disabled: !custom[name] }, icon('discard'));
    reset.addEventListener('click', () => { changeColor(name, null); renderSettings(); });
    input.addEventListener('change', () => { reset.disabled = false; });
    return h('label', { class: `color-row${custom[name] ? ' custom' : ''}` }, input, h('span', { class: 'name', text: label }), reset);
  };
  const resetAll = h('button', { class: 'link-btn', text: 'Reset all', disabled: !Object.keys(custom).length });
  resetAll.addEventListener('click', () => { changeSetting('colors', Object.fromEntries(Object.entries(app.settings.colors).filter(([t]) => t !== theme))); renderSettings(); });
  const buttons = h('div', { class: 'button-checks' }, app.settings.buttonOrder.map(b => HEAD_BUTTONS.find(([k]) => k === b)).map(([cls, label]) => {
    const box = h('input', { type: 'checkbox' });
    box.checked = app.settings.pinnedButtons.includes(cls);
    box.addEventListener('change', () => changeSetting('pinnedButtons',
      box.checked ? [...app.settings.pinnedButtons, cls] : app.settings.pinnedButtons.filter(b => b !== cls)));
    return h('label', null, box, label);
  }));
  const themeName = (THEMES.find(([t]) => t === theme) || [])[1] || theme;
  return [
    h('div', { class: 'settings-section', text: 'Theme' }),
    row('Theme', `Auto follows ${IS_MAC ? 'macOS' : 'Windows'}.`, select(app.settings.theme, THEMES, v => { changeSetting('theme', v); renderSettings(); })),
    h('div', { class: 'setting-colors' },
      h('div', { class: 'setting-colors-head' }, h('span', { text: `Colours for ${themeName}` }), resetAll),
      h('div', { class: 'color-grid' }, CUSTOM_COLORS.map(colorRow)),
      preview),
    build.appIcon == null ? null : row('App icon', "A PNG or ICO shown on the window and taskbar instead of HQ's own.", appIconControl()),
    h('div', { class: 'settings-section', text: 'Top bar' }),
    row('Weekly usage bar', 'A thin bar along the bottom of the usage button showing the weekly limit.', toggle(app.settings.weeklyBar, v => changeSetting('weeklyBar', v))),
    !SHOW_API_BALANCE ? null : row('API key balance', 'Credits left on the key, from the Console (Billing > Promotional credits), shown in the usage popup. Update it when it changes.',
      h('div', { class: 'api-key' },
        (() => { const i = h('input', { type: 'number', min: '0', step: '0.01', placeholder: 'USD left', value: app.settings.apiCreditLeft ?? '' });
          i.addEventListener('change', () => { const n = parseFloat(i.value); changeSetting('apiCreditLeft', Number.isFinite(n) && n >= 0 ? n : null); }); return i; })(),
        (() => { const i = h('input', { type: 'date', title: 'Expires on', value: app.settings.apiCreditExpires });
          i.addEventListener('change', () => changeSetting('apiCreditExpires', i.value)); return i; })())),
    h('div', { class: 'settings-section', text: 'Sessions' }),
    row('Show in new sessions', 'How much of the chat a new session shows. The eye button on a session still changes it for that session.',
      select(String(app.settings.defaultDetail), [['1', 'Everything (replies, thinking, narration, tools)'], ['2', 'Replies, thinking and narration'], ['3', 'Replies only']],
        v => { changeSetting('defaultDetail', Number(v)); for (const c of app.cells) c.applyDetail(); })),
    row('Copy on select','Selecting text in a chat copies it, as in a terminal.', toggle(app.settings.autoCopy, v => changeSetting('autoCopy', v))),
    row('Header buttons show', 'Fade in: faint until the pointer comes near. On hover: hidden until the pointer is over the header.',
      select(app.settings.buttonReveal, [['always', 'Always'], ['near', 'Fade in near the pointer'], ['hover', 'Only on hover']], v => changeSetting('buttonReveal', v))),
    h('div', { class: 'setting column' }, h('div', { class: 'setting-main' }, h('span', { class: 'name', text: 'Header buttons' }),
      h('span', { class: 'desc', text: 'Ticked buttons sit in the header; the rest are under its "…" button. Drag a header button to move it, or onto "…" to put it away.' })), buttons),
  ];
}

let appIconError = ''; // why the last icon picked was refused, shown under the buttons

/** Choose… and Reset for the custom app icon; build.appIcon says whether one is set. */
function appIconControl() {
  const run = async (cmd, set) => {
    appIconError = '';
    try {
      if (await invoke(cmd) !== false) build.appIcon = set;
    } catch (err) {
      appIconError = String(err);
    }
    renderSettings();
  };
  return h('div', { class: 'setting-buttons' },
    h('button', { class: 'btn', text: 'Choose…', onclick: () => run('pick_app_icon', true) }),
    h('button', { class: 'btn', text: 'Reset', disabled: !build.appIcon, onclick: () => run('reset_app_icon', false) }),
    appIconError ? h('span', { class: 'setting-error', text: appIconError }) : null);
}

// ---------- header buttons that fade in as the pointer comes near ----------

const FADE_NEAR_PX = 40;   // full strength within this distance of a button
const FADE_FAR_PX = 160;   // faintest beyond this
const FADE_MIN = 0.12;
const faded = new Set();   // headers whose buttons have a --near value set
let fadeFrame = 0;
let fadePoint = null;

function clearButtonFade() {
  for (const head of faded) for (const b of head.querySelectorAll(':scope > .icon-btn')) b.style.removeProperty('--near');
  faded.clear();
}

document.addEventListener('pointermove', e => {
  if (app.settings.buttonReveal !== 'near') return;
  fadePoint = [e.clientX, e.clientY];
  if (fadeFrame) return;
  fadeFrame = requestAnimationFrame(() => {
    fadeFrame = 0;
    const [x, y] = fadePoint;
    const near = new Set();
    for (const head of document.querySelectorAll('.cell-head')) {
      const r = head.getBoundingClientRect();
      if (y < r.top - FADE_FAR_PX || y > r.bottom + FADE_FAR_PX || x < r.left - FADE_FAR_PX || x > r.right + FADE_FAR_PX) continue;
      near.add(head);
      for (const b of head.querySelectorAll(':scope > .icon-btn')) {
        const br = b.getBoundingClientRect();
        if (!br.width) continue;
        const d = Math.hypot(Math.max(br.left - x, 0, x - br.right), Math.max(br.top - y, 0, y - br.bottom));
        const t = Math.min(1, Math.max(0, (d - FADE_NEAR_PX) / (FADE_FAR_PX - FADE_NEAR_PX)));
        b.style.setProperty('--near', (1 - t * (1 - FADE_MIN)).toFixed(2));
      }
    }
    for (const head of faded) {
      if (near.has(head)) continue;
      for (const b of head.querySelectorAll(':scope > .icon-btn')) b.style.removeProperty('--near');
    }
    faded.clear();
    for (const head of near) faded.add(head);
  });
});
document.documentElement.addEventListener('mouseleave', clearButtonFade);

function openSettings() {
  closePicker();
  closeResumer();
  closeTokens();
  closeMenu();
  renderSettings();
  settingsPanel.classList.remove('hidden');
}

function closeSettings() {
  settingsPanel.classList.add('hidden');
}

// ---------- the Developer tab: hidden until this code is typed with no session focused ----------

const DEV_CODE = ['ArrowUp', 'ArrowUp', 'ArrowDown', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'ArrowLeft', 'ArrowRight', 'b', 'a'];
let devCodeAt = 0; // how much of DEV_CODE has been typed
document.addEventListener('keydown', e => {
  const t = e.target;
  if (app.focused || e.ctrlKey || e.altKey || e.metaKey || (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)))) { devCodeAt = 0; return; }
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  if (key === 'Shift') return;
  devCodeAt = key === DEV_CODE[devCodeAt] ? devCodeAt + 1 : key === DEV_CODE[0] ? 1 : 0;
  if (devCodeAt < DEV_CODE.length) return;
  devCodeAt = 0;
  const on = !app.settings.developer;
  changeSetting('developer', on);
  if (!on) setKeepBusy(false); // nothing keeps running behind a hidden tab
  settingsTab = on ? 'developer' : 'general';
  const gear = $('#settings-btn');
  gear.classList.remove('dev-unlock', 'dev-lock');
  void gear.offsetWidth; // restart the animation when the code is typed twice quickly
  gear.classList.add(on ? 'dev-unlock' : 'dev-lock');
  gear.addEventListener('animationend', () => gear.classList.remove('dev-unlock', 'dev-lock'), { once: true });
  if (on) openSettings();
  else if (!settingsPanel.classList.contains('hidden')) renderSettings();
});
// A click on the top bar's empty space clears the session focus, as one on the board does.
$('#topbar').addEventListener('mousedown', e => { if (!e.target.closest('button, input, select, a')) unfocusAll(); });

// Keep busy: while on, the backend presses F15 every 30 seconds (presence.rs) so Teams stays Available, with or without
// sessions and whether or not HQ is focused. Never saved: off whenever the UI loads, so it is switched on each time it is needed.
let keepBusy = false;
function setKeepBusy(on) {
  keepBusy = on;
  invoke('set_keep_busy', { on }).catch(err => console.warn('keep busy', err));
}
setKeepBusy(false); // a reload (Ctrl+R) must not leave the backend pressing keys

$('#open-settings').addEventListener('click', () => (settingsPanel.classList.contains('hidden') ? openSettings() : closeSettings()));
$('#terminal-btn').addEventListener('click', () => invoke('open_terminal', {}).catch(err => console.error('terminal failed', err)));
$('#settings-btn').addEventListener('click', () => (settingsPanel.classList.contains('hidden') ? openSettings() : closeSettings()));
settingsPanel.addEventListener('keydown', e => {
  if (e.key === 'Escape') { e.stopPropagation(); closeSettings(); }
});
document.addEventListener('mousedown', e => {
  if (!settingsPanel.classList.contains('hidden') && !settingsPanel.contains(e.target) && !e.target.closest('#open-settings, #settings-btn')) closeSettings();
});

// ======================================================================================
// Self-update: download in the background, install when nothing would be interrupted
// ======================================================================================

const updatePill = $('#update');
const UPDATE_FIRST_CHECK_MS = 20 * 1000;
const UPDATE_EVERY_MS = 4 * 60 * 60 * 1000;
// No clicks, keys or scrolling for this long before HQ restarts itself; longer while HQ is the
// active window, since the user may be reading it.
const UPDATE_QUIET_MS = 2 * 60 * 1000;
const UPDATE_QUIET_FOCUSED_MS = 15 * 60 * 1000;
// `wanted`: the user asked to update while a restart would still lose something (see restartLosesNothing),
// so it installs as soon as it would not.
const updater = { ready: null, checking: null, installing: false, wanted: false, lastInput: Date.now() };

/** Resolves with the error text when the check fails, else null. */
function checkForUpdate() {
  if (updater.installing) return Promise.resolve(null);
  if (updater.checking) return updater.checking;
  updater.checking = (async () => {
    try {
      const info = await invoke('check_update');
      if (info) updater.ready = info;
      return null;
    } catch (err) {
      console.warn('update check failed', err); // offline, or no release yet: the next check tries again
      return String(err);
    } finally {
      updater.checking = null;
      renderUpdate();
    }
  })();
  return updater.checking;
}

/**
 * Installing closes HQ, which ends every claude process, so it waits until that loses nothing:
 * no turn running, nothing to answer, no draft, no reply the user has not seen yet, and no
 * input for a while. Cells come back from board.json and resume when next used.
 */
function safeToRestart() {
  if (Date.now() - updater.lastInput < (hqHasFocus() ? UPDATE_QUIET_FOCUSED_MS : UPDATE_QUIET_MS)) return false;
  if (!picker.classList.contains('hidden') || !resumer.classList.contains('hidden') || menuState.anchor) return false;
  return sessionsIdle() && app.cells.every(c => !c.unread);
}

/** No turn, prompt or background task running, and no unsent text or images that a restart would lose. */
function sessionsIdle() {
  return !mcpCallsInFlight() && app.cells.every(c => !(c.busy() && !c.procHosted) && !c.spawning && !c.renaming && !c.input.value.trim() && !c.attachments.length);
}

/**
 * HQ's MCP tool calls run in HQ itself (mcp.rs), not in the session host: a restart fails one in
 * flight and loses an ask_user card, which no replay restores. So a hosted cell's agent waiting
 * on one still holds an update back.
 */
function mcpCallsInFlight() {
  return mcp.cancels.size > 0 || app.cells.some(c => [...c.pending.keys()].some(id => String(id).startsWith('mcp-')));
}

/**
 * What an update the user asks for waits on. Sessions that are working are fine: they are marked
 * in the board saved before the restart and carry on by themselves after it (resumeAfterRestart).
 * Images not yet sent or read, a session still starting, a first turn and a rename in flight are not saved.
 */
function restartLosesNothing() {
  // A first turn with no session ID yet, or a fork not yet made, has no transcript of its own to resume from.
  // A session a session host runs carries on through the restart, so only what is still in this window counts for it.
  if (mcpCallsInFlight()) return false;
  return app.cells.every(c => !c.spawning && !c.renaming && !c.attachments.length && (c.procHosted || (!(c.busy() && (!c.sessionId || c.fork))
    // Images the agent may not have read yet: a resume carries text only.
    && !(c.lastSent && c.lastSent.images.length) && !c.queuedTexts.some(q => q.images))));
}

async function installUpdate() {
  if (!updater.ready || updater.installing) return;
  updater.installing = true;
  renderUpdate();
  // Decided now, while the cells still show their work: installing stops every session, after which none looks busy.
  for (const c of app.cells) {
    c.resumeMark = c.busy() && !c.missing && c.sessionId ? { queued: [...c.queuedTexts, ...c.held].map(q => q.text).filter(Boolean) } : null;
    // A prompt the agent has not answered may not be in its transcript yet; it goes with the resume, not back to the composer.
    const sent = c.lastSent;
    if (c.resumeMark && sent) {
      const text = sent.hq ? sent.restore : sent.text;
      if (text && !c.resumeMark.queued.includes(text)) c.resumeMark.queued.push(text);
      c.lastSent = null;
    }
  }
  await flushState();
  try {
    await invoke('install_update'); // on success HQ exits here and the installer restarts it
  } catch (err) {
    console.error('update failed', err);
    updater.installing = false;
    // Installing may have stopped the sessions before it failed; those carry on as after a restart.
    const marked = app.cells.filter(c => c.resumeMark);
    for (const c of marked) {
      c.resumeAfterUpdate = true;
      c.resumeQueued = c.resumeMark.queued;
    }
    for (const c of app.cells) c.resumeMark = null;
    flushState(); // drops the resume marks the board was saved with
    // After the stopped processes have reported their exit; a session still running is left alone.
    marked.forEach((c, i) => setTimeout(() => c.resumeAfterRestart(), 2000 + i * 1000));
    updater.ready = null; // the download is used up; the next check fetches it again
    renderUpdate();
  }
}

function renderUpdate() {
  const text = updatePill.querySelector('.update-text');
  updatePill.classList.toggle('hidden', !updater.ready);
  if (!updater.ready) return;
  const { version, currentVersion } = updater.ready;
  if (updater.installing) {
    text.textContent = 'Updating…';
    updatePill.title = `Installing HQ ${version}. HQ restarts when it is done.`;
  } else if (updater.wanted) {
    text.textContent = 'Updates in a moment';
    updatePill.title = `HQ ${version} installs once no image is waiting to be sent and no session is starting. Click to cancel.`;
  } else {
    text.textContent = `Update to ${version}`;
    updatePill.title = `HQ ${version} is ready (you have ${currentVersion}). It installs by itself when no session is busy, or when you close HQ. `
      + 'Click to install now: sessions that are working carry on by themselves after the restart.';
  }
}

// A click installs now, and working sessions carry on after the restart; the update installs by itself only when all are idle.
updatePill.addEventListener('click', () => {
  if (updater.installing) return;
  if (updater.wanted || !restartLosesNothing()) {
    updater.wanted = !updater.wanted;
    renderUpdate();
    return;
  }
  installUpdate();
});

const checkUpdateBtn = $('#check-update');
checkUpdateBtn.addEventListener('click', async () => {
  clearTimeout(checkUpdateBtn.resetTimer);
  if (!build.updatable) {
    checkUpdateBtn.textContent = 'This copy does not update';
  } else {
    checkUpdateBtn.disabled = true;
    checkUpdateBtn.textContent = 'Checking…';
    const err = await checkForUpdate();
    checkUpdateBtn.disabled = false;
    checkUpdateBtn.textContent = err ? 'Check failed' : updater.ready ? `${updater.ready.version} is ready` : 'Up to date';
    checkUpdateBtn.title = err || '';
  }
  checkUpdateBtn.resetTimer = setTimeout(() => { checkUpdateBtn.textContent = 'Check for updates'; checkUpdateBtn.title = ''; }, 6000);
});

for (const type of ['keydown', 'pointerdown', 'wheel']) {
  onEveryDoc(type, () => { updater.lastInput = Date.now(); }, { capture: true, passive: true }); // pop-outs count too
}
function autoCheckForUpdate() {
  if (app.settings.autoUpdate) checkForUpdate();
}
setInterval(autoCheckForUpdate, UPDATE_EVERY_MS);
setInterval(() => {
  if (updater.ready && !updater.installing && (updater.wanted ? restartLosesNothing() : safeToRestart())) installUpdate();
}, 5 * 1000);

// ======================================================================================
// Keyboard
// ======================================================================================

// A reload restarts HQ's page, which stops every claude, so the webview's own F5 and Ctrl+R (with or
// without Shift) never reload. Dev builds read the UI from disk and keep Ctrl+R (not F5, too easy to
// hit) to show edits. It listens on window in the capture phase so it runs before any other handler:
// fields that stop their keys (rename, compact) used to let F5 through to the webview.
onEveryWindow('keydown', e => {
  const mod = IS_MAC ? e.metaKey : e.ctrlKey;
  if (e.key !== 'F5' && !(mod && (e.key === 'r' || e.key === 'R' || (e.code === 'KeyR' && !e.altKey)))) return; // code: R on any layout; AltGr (Ctrl+Alt) types
  e.preventDefault();
  e.stopPropagation();
  if (build.liveUi && e.key !== 'F5' && !e.repeat) flushState().then(() => location.reload());
}, true);

onEveryDoc('keydown', e => {
  // In a pop-out, keys act on its own session; HQ's window leaves a popped-out one alone (popout.js).
  const popped = popoutCellOf(e.target);
  const cell = cellForKeys(e);
  const typing = e.target.matches?.('input, textarea, select'); // the target is document when nothing has focus
  // Cmd on a Mac (Ctrl+B, N, O there are text-field cursor keys), Ctrl elsewhere.
  const mod = IS_MAC ? e.metaKey : e.ctrlKey;
  if (e.key === 'Escape' && menuState.anchor) {
    e.preventDefault();
    closeMenu();
    return;
  }
  if (mod && e.shiftKey && !e.altKey && (e.key === 'm' || e.key === 'M') && cell) {
    e.preventDefault();
    collapseCell(cell, !cell.collapsed);
    return;
  }
  if (mod && !e.shiftKey && !e.altKey) {
    // HQ's panels open in HQ's window, so a pop-out leaves these keys to it.
    if (popped && ['n', 'N', 'o', 'O', 'u', 'U', ',', 'b', 'B'].includes(e.key)) return;
    if (e.key === 'n' || e.key === 'N') { e.preventDefault(); openPicker(); return; }
    if (e.key === 'o' || e.key === 'O') { e.preventDefault(); openResumer(); return; }
    if (e.key === 'u' || e.key === 'U') { e.preventDefault(); tokensPanel.classList.contains('hidden') ? openTokens() : closeTokens(); return; }
    if (e.key === ',') { e.preventDefault(); openSettings(); return; }
    if (e.key === 'b' || e.key === 'B') { e.preventDefault(); setSidebar(!app.sidebarOpen, !app.sidebarOpen); return; }
    if ((e.key === 'm' || e.key === 'M') && cell) { e.preventDefault(); toggleMaximize(cell); return; }
    if ((e.key === 'w' || e.key === 'W') && cell) { e.preventDefault(); cell.requestClose(cell.el.querySelector('.act-close')); return; }
    if (/^[1-9]$/.test(e.key)) {
      const target = app.cells[Number(e.key) - 1];
      if (target) {
        e.preventDefault();
        if (target.win) { focusPopout(target); return; }
        if (target.collapsed) target.setCollapsed(false);
        if (app.maximized) { app.maximized = target; layout(); }
        focusCell(target, true);
      }
      return;
    }
  }
  // A collapsed chat is not on screen, so Esc and 1/2/3 must not stop it or answer its prompts.
  if (!cell || cell.collapsed) return;
  if (e.key === 'F2') {
    e.preventDefault();
    cell.startRename();
    return;
  }
  if (e.key === 'Escape' && (popped || (picker.classList.contains('hidden') && resumer.classList.contains('hidden'))) && (cell.status === 'running' || cell.pending.size)) {
    e.preventDefault();
    cell.interrupt();
    return;
  }
  // 1/2/3 answer the top prompt when the focus is not in a text field.
  if (!typing && !e.ctrlKey && !e.metaKey && !e.altKey && /^[1-9]$/.test(e.key)) {
    const card = !cell.promptsMin && cell.prompts.firstElementChild; // minimized prompts take no hotkeys
    const run = card && card.hotkeys && card.hotkeys[Number(e.key) - 1];
    if (run) { e.preventDefault(); run(); }
  }
});

// One layout per frame while the window is being resized.
let layoutFrame = 0;
new ResizeObserver(() => {
  if (layoutFrame) return;
  layoutFrame = requestAnimationFrame(() => { layoutFrame = 0; layout(false); });
}).observe(board);

// A file dropped outside a cell would otherwise make the webview navigate to it.
onEveryDoc('dragover', e => e.preventDefault());
onEveryDoc('drop', e => e.preventDefault());

// ======================================================================================
// Persistence
// ======================================================================================

let saveTimer = null;
function saveState() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushState, 300);
}

/** Saves now instead of after the debounce; returns once the board is on disk. */
let restoring = true; // the board is not saved until the cells are back
function flushState() {
  clearTimeout(saveTimer);
  if (restoring) return Promise.resolve();
  const state = {
    version: 2,
    cells: app.cells.map(c => ({
      cwd: c.cwd,
      sessionId: c.sessionId,
      model: c.modelChoice,
      effort: c.effort,
      title: c.title,
      aiTitle: c.aiTitle || undefined,
      customTitle: c.customTitle || undefined,
      renamePending: c.renamePending || undefined,
      detail: c.detail, // saved always: a missing level restores as 2, whatever the default for new sessions is now
      progress: c.progressView || undefined,
      bandFolded: c.bandFolded || undefined,
      catchUp: c.catchUp || undefined,
      fork: c.fork || undefined,
      collapsed: c.collapsed || undefined,
      orch: c.orch || undefined,
      group: c.group || undefined,
      flexW: c.flexW !== 1 ? c.flexW : undefined,
      flexH: c.flexH !== 1 ? c.flexH : undefined,
      rect: c.win ? c.dockRect || undefined : c.rect && !c.collapsed ? c.rect : undefined, // a pop-out keeps its place on the board
      popout: c.win ? c.popRect || undefined : undefined, // and opens again there on the next start
      laneW: c.laneW !== 1 ? c.laneW : undefined,
      remote: c.remote === true ? true : undefined,
      bridgeSessionId: c.bridgeSessionId || undefined,
      draft: c.input.value.trim() ? c.input.value : undefined,
      backend: c.backend === 'claude' ? undefined : c.backend,
      api: c.apiMode || undefined,
      apiKey: c.apiKeyed || undefined,
      afk: c.afk ?? undefined,
      afkLog: c.afkLog.length ? c.afkLog : undefined,
      oneSentence: c.oneSentence || undefined,
      remoteOwn: c.remoteOwn || undefined,
      busySend: c.busySend || undefined,
      launched: c.launched || undefined,
      // Only in the save just before an update restarts HQ; the first save after it drops the mark.
      resumeAfterUpdate: c.resumeMark ? true : undefined,
      resumeQueued: c.resumeMark && c.resumeMark.queued.length ? c.resumeMark.queued : undefined,
      hqId: c.hqId,
      spawnedBy: c.spawnedBy || undefined,
      lineage: c.lineage.length ? c.lineage : undefined,
      drivenBy: c.drivenBy.length ? c.drivenBy : undefined,
      deputyLeftIds: c.deputyLeftIds.length ? c.deputyLeftIds : undefined,
      colorCwd: c.colorCwd || undefined,
      depth: c.depth || undefined,
    })),
    recent: app.recent,
    models: app.models,
    commands: app.commands,
    defaults: app.defaults,
    hermes: hermesState(),
    codex: codexState(),
    nextBackend: app.nextBackend === 'claude' ? undefined : app.nextBackend,
    pickerSort: app.pickerSort === 'name' ? 'name' : undefined,
    workspaces: app.workspaces,
    projectColors: projectColorPicks,
    claudeUpdateAt: app.claudeUpdateAt || undefined,
    remoteDefault: app.remoteDefault == null ? undefined : app.remoteDefault,
    planLimitedUntil: app.planLimitedUntil > Date.now() ? app.planLimitedUntil : undefined,
    afk: app.afk || undefined,
    deputy: app.deputy || undefined,
    afkDeputy: app.afkDeputy || undefined,
    deputyRules: app.deputyRules && (app.deputyRules.all || app.deputyRules.projects.length) ? app.deputyRules : undefined,
    deputyLog: app.deputyLog && app.deputyLog.length ? app.deputyLog : undefined,
    mcp: mcpSaved(),
    settings: app.settings,
    sidebarOpen: app.sidebarOpen,
    board: boardSizes,
  };
  return invoke('save_state', { json: JSON.stringify(state) }).catch(err => console.error('save failed', err));
}

// ======================================================================================
// First-run setup: install Claude Code and sign it in, so nobody needs a terminal
// ======================================================================================

const SETUP_POLL_MS = 2500;
const SETUP_GIVE_UP_MS = 15 * 60 * 1000; // stop waiting on a sign-in nobody finished
const LOGIN_TEXT = /not logged in|please run \/login|login expired|invalid api key|oauth token has expired/i;
const setupEl = $('#setup');
// `step`: null (hidden), 'install', 'login' or 'waiting' (sign-in window open). `skipped`: "Not now" for this run.
const setup = { step: null, busy: false, skipped: false, poll: 0, since: 0 };

/** Shows the setup card when Claude Code is missing or signed out. `force` asks again after "Not now". */
async function checkClaudeSetup({ force = false } = {}) {
  if (setup.busy || setup.step === 'waiting' || (setup.skipped && !force)) return;
  setup.skipped = false;
  const status = await invoke('claude_status').catch(err => { console.warn('claude status failed:', err); return null; });
  if (!status) return;
  if (!status.installed) showSetup('install');
  else if (status.loggedIn === false) showSetup('login');
  else if (setup.step) closeSetup();
}

function showSetup(step, error = '') {
  setup.step = step;
  const missingPath = app.settings.claudePath && step === 'install';
  const text = {
    install: missingPath
      ? `Claude Code was not found at ${app.settings.claudePath}. HQ can install it for you with Anthropic's installer and then sign you in. It takes a minute or two.`
      : "HQ runs Claude Code in each session, and it isn't installed yet. HQ can install it for you with Anthropic's installer and then sign you in. It takes a minute or two.",
    login: 'Claude Code needs you to sign in once. HQ opens the sign-in page in your browser; approve it there and HQ carries on by itself.',
    waiting: 'Finish signing in in your browser (a Claude Code window opened for it). HQ carries on by itself once you are signed in.',
  }[step];
  const button = { install: 'Install Claude Code', login: 'Sign in', waiting: 'Open sign-in again' }[step];
  $('#setup-text').textContent = text;
  const go = $('#setup-go');
  go.textContent = button;
  go.disabled = setup.busy;
  setSetupStatus(error || (step === 'waiting' ? 'Waiting for you to sign in…' : ''), !!error);
  setupEl.classList.remove('hidden');
}

function setSetupStatus(text, isError = false) {
  const el = $('#setup-status');
  el.textContent = text;
  el.classList.toggle('err', isError);
}

function closeSetup() {
  clearInterval(setup.poll);
  setup.poll = 0;
  setup.step = null;
  setupEl.classList.add('hidden');
}

async function installClaude() {
  setup.busy = true;
  $('#setup-go').disabled = true;
  setSetupStatus('Installing Claude Code… this takes a minute or two.');
  // A saved path that points nowhere would hide the new install.
  if (app.settings.claudePath) changeSetting('claudePath', '');
  try {
    await invoke('install_claude');
  } catch (err) {
    setup.busy = false;
    if (!setup.skipped) showSetup('install', String(err));
    return;
  }
  setup.busy = false;
  if (setup.skipped) return; // "Not now" while it installed: the install stays, the sign-in waits for the next ask
  // A fresh install is current; `claude update` can wait for its usual turn.
  app.claudeUpdateAt = Date.now();
  saveState();
  const status = await invoke('claude_status').catch(() => null);
  if (status && status.loggedIn === true) return finishSetup(); // a reinstall may already be signed in
  signInClaude();
}

async function signInClaude() {
  setup.busy = true;
  $('#setup-go').disabled = true;
  try {
    await invoke('login_claude');
  } catch (err) {
    setup.busy = false;
    if (!setup.skipped) showSetup('login', String(err));
    return;
  }
  setup.busy = false;
  if (setup.skipped) return;
  showSetup('waiting');
  setup.since = Date.now();
  clearInterval(setup.poll);
  setup.poll = setInterval(pollSignIn, SETUP_POLL_MS);
}

let pollingSignIn = false;
async function pollSignIn() {
  if (pollingSignIn) return; // `claude auth status` can take longer than the interval
  pollingSignIn = true;
  try {
    const status = await invoke('claude_status').catch(() => null);
    if (setup.step !== 'waiting') return;
    if (status && status.loggedIn === true) return finishSetup();
    setSetupStatus(status && status.loggedIn === false
      ? 'Waiting for you to sign in…'
      : 'Could not confirm sign-in yet; HQ will keep checking.');
    if (Date.now() - setup.since > SETUP_GIVE_UP_MS) {
      clearInterval(setup.poll);
      showSetup('login', 'Still not signed in. Click Sign in to try again.');
    }
  } finally {
    pollingSignIn = false;
  }
}

function finishSetup() {
  invoke('finish_login').catch(() => {});
  closeSetup();
  refreshUsage();
}

$('#setup-go').addEventListener('click', () => {
  if (setup.busy) return;
  if (setup.step === 'install') installClaude();
  else signInClaude();
});
$('#setup-skip').addEventListener('click', () => {
  setup.skipped = true;
  setup.busy = false;
  closeSetup();
});

async function restore() {
  await invoke('kill_all_sessions').catch(() => {});
  build = await invoke('build_info').catch(() => build);
  $('#hq-version').textContent = build.version ? `HQ ${build.version}` : 'HQ';
  if (build.profile) {
    const tag = $('#profile');
    tag.textContent = build.profile;
    tag.title = `This copy keeps its own sessions, separate from the installed HQ (profile "${build.profile}", version ${build.version}).`;
    tag.classList.remove('hidden');
  }
  let state = null;
  try {
    const raw = await invoke('load_state');
    state = raw ? JSON.parse(raw) : null;
  } catch (err) {
    console.error('load failed', err);
  }
  app.recent = Array.isArray(state && state.recent) ? state.recent : [];
  app.models = sanitizeModels(state && state.models);
  app.commands = sanitizeCommands(state && state.commands);
  app.claudeUpdateAt = state && Number.isFinite(state.claudeUpdateAt) ? state.claudeUpdateAt : 0;
  app.remoteDefault = state && typeof state.remoteDefault === 'boolean' ? state.remoteDefault : null;
  app.planLimitedUntil = state && Number.isFinite(state.planLimitedUntil) ? state.planLimitedUntil : 0;
  app.afk = sanitizeAfk(state && state.afk);
  app.deputy = state && typeof state.deputy === 'string' ? state.deputy : null;
  app.afkDeputy = state && typeof state.afkDeputy === 'string' && state.afkDeputy === app.deputy ? state.afkDeputy : null;
  app.deputyRules = sanitizeDeputyRules(state && state.deputyRules);
  app.deputyLog = sanitizeDeputyLog(state && state.deputyLog);
  app.apiKeyHint = await invoke('api_key_hint').catch(() => null);
  app.settings = sanitizeSettings(state && state.settings);
  applySettings();
  // (updateClaude runs at the end: its first save must not write a board that has no cells yet)
  app.defaults = sanitizeDefaults(state && (state.defaults || (state.cells || []).at(-1)));
  hermesRestore(state && state.hermes);
  codexRestore(state && state.codex);
  mcpRestore(state && state.mcp);
  app.pickerSort = state && state.pickerSort === 'name' ? 'name' : 'recent';
  // Boards saved before Codex kept the picker's choice as a Hermes flag.
  app.nextBackend = state && typeof state.nextBackend === 'string' ? state.nextBackend : state && state.hermes && state.hermes.next === true ? 'hermes' : 'claude';
  app.workspaces = sanitizeWorkspaces(state && state.workspaces);
  projectColorPicks = sanitizeProjectColors(state && state.projectColors);
  app.sidebarOpen = !!(state && state.sidebarOpen);
  Object.assign(boardSizes, sanitizeBoardSizes(state && state.board));
  sidebar.classList.toggle('hidden', !app.sidebarOpen);
  $('#toggle-sidebar').classList.toggle('on', app.sidebarOpen);
  // Cells whose folder is gone stay on the board, marked, so a rename or an unplugged drive loses nothing.
  const saved = ((state && state.cells) || []).filter(c => c && c.cwd);
  const exists = await Promise.all(saved.map(c => invoke('folder_exists', { path: c.cwd }).catch(() => false)));
  // Sessions a session host kept running while HQ was closed (an update), or while this page reloaded.
  const hosted = await invoke('host_sessions').catch(err => { console.warn('host sessions', err); return []; });
  const claimed = new Set();
  saved.forEach((c, i) => {
    // Version 1 saved the model Claude reported, not one the user picked; drop it so the cell follows the default.
    if ((state.version || 1) < 2) c.model = null;
    const backend = c.backend || 'claude';
    const h = hosted.find(x => x.cellKey && x.cellKey === c.hqId && x.backend === backend && !claimed.has(x.id));
    if (h) claimed.add(h.id);
    addCell({ ...c, missing: c.backend === 'cloud' ? false : !exists[i], remote: c.remote === true, hosted: h ? { id: h.id, fromMs: h.replayFromMs || h.startedMs } : null }, { restore: true, batch: true });
  });
  // No cell claims these (closed just before HQ went, say): nothing could reach them.
  for (const h of hosted) if (!claimed.has(h.id)) invoke('kill_session', { id: h.id }).catch(() => {});
  // Each restored cell took focus in turn; a collapsed one must not keep it.
  if (app.focused && app.focused.collapsed) {
    const open = app.cells.find(c => !c.collapsed);
    if (open) focusCell(open, true);
  }
  tidyGroups(); // a saved group whose other cells did not come back
  keepGroupsTogether();
  layout(false); // the board appears in place, without gliding
  updateSummary();
  renderSidebar();
  for (const c of app.cells) if (!c.collapsed) autoGrow(c.input); // restored drafts, now that the cells are laid out
  // Sessions that were in windows of their own go back into them. Where the webview opens no window
  // (macOS can refuse one no click asked for), they stay on the board.
  for (const c of app.cells) if (c.popReopen) { c.popReopen = false; popOut(c, c.popRect, { focus: false }); }
  restoring = false;
  syncAfk(); // an AFK that ended while HQ was closed lists what it did
  saveState(); // anything saved while the board was coming back (and drops the resume marks)
  // A second apart, so a board of working sessions does not start every agent at once.
  app.cells.filter(c => c.resumeAfterUpdate).forEach((c, i) => setTimeout(() => c.resumeAfterRestart(), i * 1000));
  updateClaude(); // after the cells are back: it saves the time of the run
  checkClaudeSetup(); // a first run without Claude Code, or signed out: offer to fix it
  if (app.focused) focusCell(app.focused, true);
  setTimeout(() => refreshUsage(), 1500);
  setTimeout(autoCheckForUpdate, UPDATE_FIRST_CHECK_MS);
  openLaunches();
}

/**
 * Opens the sessions that `hq.exe --new-session <folder> [--model m] [--effort e]
 * [--permission-mode p] [--prompt text]` asked for, and sends each one's prompt.
 */
async function openLaunches() {
  if (restoring) return; // restore() opens them once the board is back
  const requests = await invoke('take_launches').catch(() => []);
  for (const r of requests) await openLaunch(r).catch(err => console.error('launch failed', r.cwd, err));
}

async function openLaunch(r) {
  const missing = !(await invoke('folder_exists', { path: r.cwd }).catch(() => false));
  const opts = { cwd: r.cwd, missing, launched: true };
  if (r.model) opts.model = r.model;
  if (r.effort) opts.effort = r.effort;
  // --permission-mode is ignored: every session runs in SESSION_MODE.
  const cell = addNewCell(opts);
  if (r.prompt) {
    cell.launchPrompt = r.prompt.trim(); // as submit() reads the composer
    cell.input.value = r.prompt;
    autoGrow(cell.input);
    if (!missing) cell.submit(); // a missing folder keeps the prompt as a draft
  }
}

window.__TAURI__.event.listen('launch', openLaunches).catch(err => console.error('launch listener failed', err));

restore();

// ======================================================================================
// Closing HQ: the window's close button asks first while sessions are working (main.rs, CloseGuard)
// ======================================================================================

let quitDialog = null;

function closeHq() {
  flushState().catch(() => {}).finally(() => invoke('close_window').catch(err => console.error('close failed', err)));
}

/** Names what closing would stop, and closes only on a yes. Esc or a click outside keeps HQ open. */
function confirmClose(working) {
  if (quitDialog) { quitDialog.querySelector('.quit-stay').focus(); return; }
  const names = working.slice(0, 4).map(c => `${baseName(c.colorCwd || c.cwd) || c.cwd} · ${c.displayTitle() || 'New session'} (${stateOf(c)[1].toLowerCase()})`);
  const more = working.length - names.length;
  const close = () => { if (!quitDialog) return; quitDialog.remove(); quitDialog = null; };
  const stay = h('button', { class: 'btn primary quit-stay', type: 'button', onclick: close }, 'Keep HQ open');
  const quit = h('button', { class: 'btn danger', type: 'button', onclick: () => { close(); closeHq(); } }, 'Close HQ anyway');
  quitDialog = h('div', { class: 'setup', role: 'alertdialog', 'aria-modal': 'true', 'aria-labelledby': 'quit-title' },
    h('div', { class: 'setup-card' },
      h('div', { class: 'setup-title', id: 'quit-title', text: `${working.length} session${working.length === 1 ? ' is' : 's are'} still working` }),
      h('div', { class: 'setup-text', text: 'Closing HQ stops them, with any turn, question or background task in flight.' }),
      h('ul', { class: 'quit-list' }, names.map(n => h('li', { text: n })), more > 0 ? h('li', { text: `and ${more} more` }) : null),
      h('div', { class: 'setup-actions' }, stay, quit)));
  quitDialog.addEventListener('mousedown', e => { if (e.target === quitDialog) close(); });
  quitDialog.addEventListener('keydown', e => {
    e.stopPropagation(); // Esc must not also stop a session
    if (e.key === 'Escape') { e.preventDefault(); close(); }
  });
  document.body.append(quitDialog);
  stay.focus();
}

window.__TAURI__.event.listen('close-requested', () => {
  invoke('close_ack').catch(() => {});
  const working = app.cells.filter(c => c.busy() || c.spawning);
  if (working.length) confirmClose(working);
  else closeHq();
}).catch(err => console.error('close listener failed', err));
