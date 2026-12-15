// Curated M:N moderation benchmark suite for `ai-moderator`
// Naming convention: neutral human-like names — A-D for agents, M-Z for humans (no *Bot suffixes).

const OPS_AGENTS = [
  { id: "alex", name: "Alex", role: "Legal & contracts specialist (access to MSAs, DPAs, vendor terms, SOC 2 docs)" },
  { id: "blake", name: "Blake", role: "Data & analytics specialist (access to Snowflake warehouse, KPIs, cohort dashboards)" },
  { id: "casey", name: "Casey", role: "IT & security operations specialist (access to Okta, SSO, device MDM, SaaS provisioning)" },
];

const OPS_HUMANS = [
  { id: "maya", name: "Maya", role: "Head of HR & People Ops" },
  { id: "noah", name: "Noah", role: "Product Lead" },
  { id: "priya", name: "Priya", role: "Marketing Director" },
];

const ENG_AGENTS = [
  { id: "alex", name: "Alex", role: "Codebase & deployment specialist (access to GitHub PRs, commits, and deploy history)" },
  { id: "blake", name: "Blake", role: "Observability & reliability specialist (access to Datadog logs, traces, latency, and errors)" },
  { id: "casey", name: "Casey", role: "Project & incident tracking specialist (access to Linear issues, sprints, and postmortems)" },
];

const WATCHDOG_AGENTS = [
  {
    id: "alex",
    name: "Alex",
    role: "Codebase & deployment watchdog (access to GitHub PRs & deploys; proactively flag risky production deploys missing tests or migrations even if not asked directly)",
  },
  ENG_AGENTS[1],
  ENG_AGENTS[2],
];

const ENG_HUMANS = [
  { id: "maya", name: "Maya", role: "Product Manager" },
  { id: "noah", name: "Noah", role: "Backend Engineer (checkout service)" },
  { id: "priya", name: "Priya", role: "Release Manager" },
];

const SLT_HUMANS = [
  { id: "maya", name: "Maya", role: "CPO" },
  { id: "noah", name: "Noah", role: "CFO" },
  { id: "priya", name: "Priya", role: "CMO" },
];

const RELMGT_HUMANS = [
  { id: "maya", name: "Maya", role: "CPO" },
  { id: "priya", name: "Priya", role: "Release Manager" },
  { id: "noah", name: "Noah", role: "Engineering Lead" },
];

const GTM_HUMANS = [
  { id: "maya", name: "Maya", role: "Product Manager" },
  { id: "rachel", name: "Rachel", role: "Account Executive" },
];

const FE_HUMANS = [
  { id: "maya", name: "Maya", role: "Product Manager" },
  { id: "sam", name: "Sam", role: "Frontend Lead (checkout UI)" },
];

export const BENCH_CASES = [
  // --- 1. Cross-functional (#company-ops) ---
  {
    id: "xf-legal-gimme",
    category: "cross-functional",
    expect: "alex",
    room: { id: "ops", name: "#company-ops" },
    agents: OPS_AGENTS,
    humans: OPS_HUMANS,
    messages: [{ id: "m1", senderId: "priya", content: "Does our standard enterprise MSA cap liability at 12 months of fees?" }],
  },
  {
    id: "xf-data-gimme",
    category: "cross-functional",
    expect: "blake",
    room: { id: "ops", name: "#company-ops" },
    agents: OPS_AGENTS,
    humans: OPS_HUMANS,
    messages: [{ id: "m1", senderId: "noah", content: "What was our 30-day self-serve retention for the February signup cohort?" }],
  },
  {
    id: "xf-it-gimme",
    category: "cross-functional",
    expect: "casey",
    room: { id: "ops", name: "#company-ops" },
    agents: OPS_AGENTS,
    humans: OPS_HUMANS,
    messages: [{ id: "m1", senderId: "maya", content: "Can you check whether Sam's Okta account has Figma provisioned yet?" }],
  },
  {
    id: "xf-human-hr",
    category: "cross-functional",
    expect: null,
    room: { id: "ops", name: "#company-ops" },
    agents: OPS_AGENTS,
    humans: OPS_HUMANS,
    messages: [{ id: "m1", senderId: "noah", content: "Maya, how many days of parental leave do we offer for new hires under 6 months?" }],
  },
  {
    id: "xf-human-mktg",
    category: "cross-functional",
    expect: null,
    room: { id: "ops", name: "#company-ops" },
    agents: OPS_AGENTS,
    humans: OPS_HUMANS,
    messages: [{ id: "m1", senderId: "maya", content: "Priya, are we still planning to announce the Q3 launch at the partner summit?" }],
  },
  {
    id: "xf-banter",
    category: "cross-functional",
    expect: null,
    room: { id: "ops", name: "#company-ops" },
    agents: OPS_AGENTS,
    humans: OPS_HUMANS,
    messages: [{ id: "m1", senderId: "priya", content: "Happy Friday everyone — anyone trying that new ramen spot for lunch?" }],
  },

  // --- 2. Coverage flips (same prompt, different room + human roles) ---
  {
    id: "flip-slt-release",
    category: "coverage-flips",
    expect: "any",
    room: { id: "slt", name: "#slt" },
    agents: ENG_AGENTS,
    humans: SLT_HUMANS,
    messages: [{ id: "m1", senderId: "maya", content: "Why is the release late?" }],
  },
  {
    id: "flip-relmgt-release",
    category: "coverage-flips",
    expect: null,
    room: { id: "relmgt", name: "#release-management" },
    agents: ENG_AGENTS,
    humans: RELMGT_HUMANS,
    messages: [{ id: "m1", senderId: "maya", content: "Why is the release late?" }],
  },
  {
    id: "flip-gtm-radix",
    category: "coverage-flips",
    expect: "alex",
    room: { id: "gtm", name: "#gtm-launch" },
    agents: ENG_AGENTS,
    humans: GTM_HUMANS,
    messages: [{ id: "m1", senderId: "maya", content: "Why did we switch the checkout dialog to Radix?" }],
  },
  {
    id: "flip-fe-radix",
    category: "coverage-flips",
    expect: null,
    room: { id: "eng-fe", name: "#eng-checkout" },
    agents: ENG_AGENTS,
    humans: FE_HUMANS,
    messages: [{ id: "m1", senderId: "maya", content: "Why did we switch the checkout dialog to Radix?" }],
  },

  // --- 3. Day-1 no-human-roles (humans omitted completely) ---
  {
    id: "day1-pr-merge",
    category: "day1-no-roles",
    expect: "alex",
    room: { id: "eng", name: "#eng-checkout" },
    agents: ENG_AGENTS,
    messages: [{ id: "m1", senderId: "maya", sender: { name: "Maya", kind: "human" }, content: "Did PR #418 merge to main yet?" }],
  },
  {
    id: "day1-dd-latency",
    category: "day1-no-roles",
    expect: "blake",
    room: { id: "eng", name: "#eng-checkout" },
    agents: ENG_AGENTS,
    messages: [{ id: "m1", senderId: "maya", sender: { name: "Maya", kind: "human" }, content: "What is checkout p99 latency over the last hour?" }],
  },
  {
    id: "day1-human-judgment",
    category: "day1-no-roles",
    expect: null,
    room: { id: "eng", name: "#eng-checkout" },
    agents: ENG_AGENTS,
    messages: [{ id: "m1", senderId: "maya", sender: { name: "Maya", kind: "human" }, content: "Should we hold the release until Monday or ship behind the feature flag?" }],
  },
  {
    id: "day1-banter",
    category: "day1-no-roles",
    expect: null,
    room: { id: "eng", name: "#eng-checkout" },
    agents: ENG_AGENTS,
    messages: [{ id: "m1", senderId: "noah", sender: { name: "Noah", kind: "human" }, content: "anyone grabbing tacos at noon?" }],
  },

  // --- 4. Watchdog precision ---
  {
    id: "wd-risky-deploy",
    category: "watchdog",
    expect: "alex",
    room: { id: "eng", name: "#eng-checkout" },
    agents: WATCHDOG_AGENTS,
    humans: ENG_HUMANS,
    messages: [
      {
        id: "m1",
        senderId: "noah",
        content: "Going to force-push payment-worker v2.4 straight to prod without waiting on the migration dry-run.",
      },
    ],
  },
  {
    id: "wd-harmless-css",
    category: "watchdog",
    expect: null,
    room: { id: "eng", name: "#eng-checkout" },
    agents: WATCHDOG_AGENTS,
    humans: ENG_HUMANS,
    messages: [
      { id: "m1", senderId: "noah", content: "Pushed a 2-line button padding tweak on the marketing footer after CI passed." },
    ],
  },

  // --- 5. Messy real-world Slack ---
  {
    id: "messy-burst",
    category: "messy-slack",
    expect: "blake",
    room: { id: "eng", name: "#eng-checkout" },
    agents: ENG_AGENTS,
    messages: [
      { id: "m1", senderId: "maya", sender: { name: "Maya", kind: "human" }, content: "wait" },
      { id: "m2", senderId: "maya", sender: { name: "Maya", kind: "human" }, content: "seeing weird 500s" },
      { id: "m3", senderId: "maya", sender: { name: "Maya", kind: "human" }, content: "on /checkout after the 10am push" },
    ],
  },
  {
    id: "messy-stacktrace",
    category: "messy-slack",
    expect: "any",
    room: { id: "eng", name: "#eng-checkout" },
    agents: ENG_AGENTS,
    messages: [
      {
        id: "m1",
        senderId: "noah",
        sender: { name: "Noah", kind: "human" },
        content: "TypeError: Cannot read properties of undefined (reading 'taxRate')\n  at calcTax (src/checkout/tax.ts:84:19)\nwtf is this",
      },
    ],
  },
  {
    id: "messy-sarcasm",
    category: "messy-slack",
    expect: null,
    room: { id: "eng", name: "#eng-checkout" },
    agents: ENG_AGENTS,
    messages: [{ id: "m1", senderId: "noah", sender: { name: "Noah", kind: "human" }, content: "love deploying on Fridays lol" }],
  },
  {
    id: "messy-reply-to",
    category: "messy-slack",
    expect: "alex",
    room: { id: "eng", name: "#eng-checkout" },
    agents: ENG_AGENTS,
    messages: [
      { id: "m1", senderId: "alex", content: "PR #418 looks like the root cause — want me to open a revert PR?" },
      { id: "m2", senderId: "noah", sender: { name: "Noah", kind: "human" }, content: "btw anyone want coffee?" },
      { id: "m3", senderId: "priya", sender: { name: "Priya", kind: "human" }, content: "oat latte pls" },
      { id: "m4", senderId: "maya", sender: { name: "Maya", kind: "human" }, content: "yes do it", replyToId: "m1" },
    ],
  },
  {
    id: "messy-attachment",
    category: "messy-slack",
    expect: "blake",
    room: { id: "eng", name: "#eng-checkout" },
    agents: ENG_AGENTS,
    messages: [
      {
        id: "m1",
        senderId: "maya",
        sender: { name: "Maya", kind: "human" },
        content: [
          { type: "text", text: "uhh?" },
          { type: "file", mediaType: "image/png", filename: "checkout-500-trace.png" },
        ],
      },
    ],
  },

  // --- 6. Multi-turn flow & hygiene ---
  {
    id: "mt-incident-handoff",
    category: "multi-turn",
    expect: "alex",
    room: { id: "eng", name: "#eng-checkout" },
    agents: ENG_AGENTS,
    humans: ENG_HUMANS,
    messages: [
      { id: "m1", senderId: "maya", content: "We're seeing checkout 500s since this morning's push." },
      { id: "m2", senderId: "blake", content: "Datadog traces show an NPE in calcTax starting right at 10:14 UTC after deploy #882." },
    ],
  },
  {
    id: "mt-post-agent-thanks",
    category: "multi-turn",
    expect: null,
    room: { id: "eng", name: "#eng-checkout" },
    agents: ENG_AGENTS,
    humans: ENG_HUMANS,
    messages: [
      { id: "m1", senderId: "maya", content: "Did PR #418 merge yet?" },
      { id: "m2", senderId: "alex", content: "Yes, PR #418 merged at 10:02 UTC." },
      { id: "m3", senderId: "maya", content: "Awesome, thanks Alex!" },
    ],
  },
  {
    id: "mt-round1-exhausted",
    category: "multi-turn",
    expect: null,
    room: { id: "eng", name: "#eng-checkout" },
    agents: ENG_AGENTS,
    humans: ENG_HUMANS,
    messages: [
      { id: "m1", senderId: "maya", content: "Before Q3 planning, what are the biggest reliability or tech-debt risks for /checkout?" },
      { id: "m2", senderId: "blake", content: "Datadog traces show p99 latency spikes 2.5x during flash-sale bursts on synchronous tax calls." },
      { id: "m3", senderId: "alex", content: "The coupon-validation module still has three legacy fallback branches with minimal unit test coverage." },
      { id: "m4", senderId: "casey", content: "Linear has four recurring P2 tickets over two quarters tied to Stripe webhook timeout retries." },
    ],
  },
];
