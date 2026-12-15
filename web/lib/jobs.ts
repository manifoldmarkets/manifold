import { type JobEmployer } from 'common/job-seeker'

export type Job = {
  title: string
  location: string
  // Collapsed-card pay line; leave it out when the employer publishes none.
  comp?: string
  blurb: string
  intro: string
  whatYoullDo: string[]
  whatWereLookingFor: string[]
  contactEmail: string
  employmentType?: 'Full time' | 'Internship'
  // Program length, shown in the type pill (e.g. "Internship · 12 weeks").
  duration?: string
  team?: string
  sourceUrl?: string
  workArrangement?: string
  // Shown one per line in the expanded card (published base, then estimate).
  compDetails?: string[]
  // Tracking URL (opens in a new tab) or mailto. Without it the card emails
  // contactEmail with the role in the subject.
  applicationUrl?: string
  // Shown above the apply button in place of "To apply, email <contactEmail>."
  applyText?: string
}

// An employer on the board. Apply links are tracked and, for signed-in users,
// recorded per employer (set-job-applied), so every employer needs a slug
// from JOB_EMPLOYERS.
export type JobBoardEmployer = {
  id: JobEmployer
  name: string
}

export const UPSTART: JobBoardEmployer = { id: 'upstart', name: 'Upstart' }

export const MNX: JobBoardEmployer = { id: 'mnx', name: 'MNX' }

// Upstart recruiting issued one Greenhouse tracking link per role (28 Oct
// 2026). Applying through it tags Manifold as the candidate source in their
// dashboard, so a role's Apply and details links must both use it. Ask
// Upstart for a link before listing a new role.
export const UPSTART_EMAIL = 'joe.orsini@upstart.com'

const remote =
  'Remote with regular in-person collaboration; most teams meet once or twice per quarter for 2–4 days.'
// Total comp is estimated at 5/3 of base until Upstart supplies per-role
// figures: the ratio implied by its indicative midpoint of ~$320k total on
// ~$192k base (~$30k target bonus + ~$98k equity). Rounded to $5k.

// These are specific openings, not an automatically maintained feed. Remove a
// filled role from this array via PR, following the existing board's removal
// process. comp is the collapsed-card figure (US estimate); compDetails lists
// the published base ranges and the estimates by country.
//
// On 11 Nov 2026 Upstart consolidated its Applied Scientist postings into three
// levels under one requisition (1139); those replace the earlier Applied and
// Staff Applied Scientist listings. On 12 Nov Upstart corrected their pay
// ranges so each lists a US range in USD and a Canada range in CAD; all six
// roles' ranges were re-checked on Upstart's Greenhouse board on 13 Nov. Senior
// US total comp is the figure Upstart recruiting gave; the other US totals are
// estimated as above. Canada totals scale the Canada base by the same ratio as
// the role's US figures.
//
// Each listing is a short, plain-language summary of its posting, written to
// get readers to open the full posting on Upstart's site. "What we're looking
// for" gives the posting's minimum qualifications, in simple words. The one
// preferred qualification shown is the graduate degree, because Upstart
// recruiting asked on 12 Nov 2026 that it be called out. Other preferred qualifications are left to the posting.
// Checked against Upstart's Greenhouse postings on 10 Dec 2026.
//
// The internship is listed first because Manifold's audience skews
// early-career.
export const UPSTART_JOBS: Job[] = [
  {
    title: 'Applied Scientist Intern',
    team: 'Machine Learning · R-00328',
    employmentType: 'Internship',
    duration: '12 weeks',
    location: 'Remote (US)',
    comp: '$68–$72/hour',
    blurb:
      'Test your own ideas for improving Upstart’s lending models, with a mentor from the ML team.',
    intro:
      'Upstart’s models help banks and credit unions decide who to lend to, by predicting how likely each borrower is to pay back a loan. As an intern, you’ll find a problem or an opportunity in those models, investigate it yourself, and present what you learn to the ML team. Experienced ML practitioners will mentor you.',
    whatYoullDo: [
      'Research ways to make a model more accurate or more useful to the business.',
      'Design experiments to test your ideas and check the results carefully.',
      'Write up what you found and recommend what the team should do next.',
    ],
    whatWereLookingFor: [
      'You’re a student (bachelor’s, master’s or PhD) in math, statistics, physics, econometrics, computer science or a related quantitative field, graduating by 2028. PhD students graduating by summer 2028 are preferred.',
      'Strong fundamentals in statistics, probability and machine learning theory.',
      'You can analyze data and test models in Python, and write basic SQL.',
      'You can use coding agents like Claude Code or Codex efficiently.',
      'You’re curious, motivated and humble, communicate clearly and work well with others.',
    ],
    contactEmail: UPSTART_EMAIL,
    applicationUrl: 'https://grnh.se/9b5rkxlx1us',
    workArrangement:
      'A 12-week program, fully remote in the US, with one or two in-person collaboration sessions of 2–4 days.',
    sourceUrl: 'https://careers.upstart.com/jobs/applied-scientist-intern',
  },
  {
    title: 'Applied Scientist',
    team: 'Machine Learning · 1139',
    location: 'Remote (US/Canada, excl. Quebec)',
    comp: 'US est. total comp ~$235k–$325k',
    compDetails: [
      'US base: $141,500–$196,000; Canada base: $130,900–$160,000 CAD',
      'US est. total: ~$235k–$325k; Canada est. total: ~$220k–$265k CAD',
    ],
    blurb:
      'Build and test the models that help banks decide who to lend to. Open to new grads.',
    intro:
      'Upstart’s Machine Learning team builds the models that predict how likely a borrower is to pay back a loan. Banks and credit unions use them to decide who to lend to. As an Applied Scientist, you’ll build and test those models with other scientists and engineers, and help run them in production.',
    whatYoullDo: [
      'Build, train and test models that make better predictions for lending decisions.',
      'Look for patterns in large datasets and turn them into model features.',
      'Run experiments to check whether a change really helps.',
      'Work with engineers to put models into production and keep improving them.',
    ],
    whatWereLookingFor: [
      'A bachelor’s in computer science, engineering, math, statistics or a similar field, or equivalent practical experience. A master’s or PhD in a quantitative field is strongly preferred, ideally a PhD.',
      '0–2 years of experience in machine learning, applied statistics or a related quantitative field. New grads are welcome.',
      'You’ve built or tested a machine learning model in Python.',
      'You’ve used statistics, such as hypothesis tests, regression or predictive models, to analyze data.',
    ],
    contactEmail: UPSTART_EMAIL,
    applicationUrl: 'https://grnh.se/uwqm8abw1us',
    workArrangement: remote,
    sourceUrl:
      'https://careers.upstart.com/jobs/applied-scientist-8180df44-08c6-4cbd-85b7-9e219310e3cb',
  },
  {
    title: 'Senior Applied Scientist',
    team: 'Machine Learning · 1139',
    location: 'Remote (US/Canada, excl. Quebec)',
    comp: 'US est. total comp ~$300k–$396k',
    compDetails: [
      'US base: $167,700–$231,800; Canada base: $159,000–$193,000 CAD',
      'US est. total: ~$300k–$396k; Canada est. total: ~$285k–$330k CAD',
    ],
    blurb: 'Own modeling problems from the first question to production.',
    intro:
      'Upstart’s Machine Learning team builds the models that help banks and credit unions decide who to lend to. As a Senior Applied Scientist, you’ll own hard modeling problems from start to finish, from working out the question to shipping the model, and help shape how the team does its science.',
    whatYoullDo: [
      'Lead models end to end: frame the problem, experiment, ship and measure.',
      'Try new modeling approaches to make predictions more accurate and reliable.',
      'Turn what engineering, product and business teams need into clear modeling goals.',
      'Review the team’s methods and share what you know.',
    ],
    whatWereLookingFor: [
      'A bachelor’s in computer science, engineering, math, statistics or a similar field, or equivalent practical experience. A master’s or PhD in a quantitative field is strongly preferred, ideally a PhD.',
      '3 years of building and testing machine learning models, or applying statistics to problems meant for production.',
      'You build models in Python with standard machine learning libraries.',
      'You’ve designed experiments and evaluated them with statistical methods and performance metrics.',
      'You’ve implemented, deployed or maintained a machine learning model in production.',
    ],
    contactEmail: UPSTART_EMAIL,
    applicationUrl: 'https://grnh.se/jucexs1a1us',
    workArrangement: remote,
    sourceUrl:
      'https://careers.upstart.com/jobs/senior-applied-scientist-f9734550-44d4-48a0-85f7-57281a66039d',
  },
  {
    title: 'Staff Applied Scientist',
    team: 'Machine Learning · 1139',
    location: 'Remote (US/Canada, excl. Quebec)',
    comp: 'US est. total comp ~$335k–$460k',
    compDetails: [
      'US base: $199,500–$276,000; Canada base: $177,700–$220,000 CAD',
      'US est. total: ~$335k–$460k; Canada est. total: ~$295k–$365k CAD',
    ],
    blurb:
      'Lead complex, high-impact machine learning projects and help shape modeling decisions across teams.',
    intro:
      'Upstart’s Machine Learning team builds the models behind its lending marketplace. As a Staff Applied Scientist, you’ll lead complex, high-impact projects: choose the scientific approach, steer modeling decisions across teams, and raise the bar for how models are built and tested.',
    whatYoullDo: [
      'Turn broad business goals into a scientific plan with measurable results.',
      'Lead the design of advanced models where accuracy, reliability and scale are hard.',
      'Find ways to improve how models are built, tested and run across teams.',
      'Mentor scientists and set best practices.',
    ],
    whatWereLookingFor: [
      'A bachelor’s in computer science, engineering, math, statistics or a similar field, or equivalent practical experience. A master’s or PhD in a quantitative field is strongly preferred, ideally a PhD.',
      '4 years of building machine learning models or applying advanced statistics to hard quantitative problems.',
      'You’ve led the design and build of a machine learning system used in production.',
      'You’ve used advanced machine learning methods and statistical evaluation techniques on large datasets.',
      'You’ve defined the technical approach or architecture for a machine learning project with multiple stakeholders or systems.',
    ],
    contactEmail: UPSTART_EMAIL,
    applicationUrl: 'https://grnh.se/ar1jgwyz1us',
    workArrangement: remote,
    sourceUrl:
      'https://careers.upstart.com/jobs/staff-applied-scientist-2f49df47-93dc-41f7-8dd6-b43e45166c8d',
  },
  {
    title: 'Principal Data Scientist',
    team: 'Product & Growth Analytics · R-00264',
    location: 'Remote (US/Canada, excl. Quebec)',
    comp: 'US est. total comp ~$325k–$450k',
    compDetails: [
      'US base: $195,300–$270,400; Canada base: $182,800–$230,000 CAD',
      'US est. total: ~$325k–$450k; Canada est. total: ~$305k–$385k CAD',
    ],
    blurb:
      'Help leaders make big product and spending calls with experiments and causal analysis.',
    intro:
      'Upstart is expanding into subscription products and rethinking how it uses data science. As a Principal Data Scientist on the Product & Growth Analytics team, you’ll work with product, marketing, finance and ML leaders on the decisions in their areas: find the questions that matter, run the experiments, and build tools such as forecasting and attribution models that the team uses.',
    whatYoullDo: [
      'Find the questions others miss and help set the agenda.',
      'Run experiments, from A/B tests to causal inference, and own the results.',
      'Build tools such as forecasting, spend allocation, incrementality and attribution models.',
      'Turn messy business problems into clear frameworks leaders can act on.',
    ],
    whatWereLookingFor: [
      '8+ years in data science or a similar quantitative role, shaping product or business strategy.',
      'You’re an expert in experiment design and A/B testing, and can choose and apply the right causal inference method for a messy business problem.',
      'You’re a strong Python (or similar) coder and have built tools that help people across the business.',
      'You’ve repeatedly helped non-technical partners make decisions with data, and can explain both the big picture and the technical details.',
      'You’re comfortable with ambiguity and ask the questions that help set direction.',
      'You know how ML is applied, can work with ML or data science teams on technical problems, and are familiar with personalization, recommendation or matching systems.',
    ],
    contactEmail: UPSTART_EMAIL,
    applicationUrl: 'https://grnh.se/2y3wbm1i1us',
    workArrangement: remote,
    sourceUrl: 'https://careers.upstart.com/jobs/principal-data-scientist',
  },
  {
    title: 'Principal Data Scientist, Marketing Measurement',
    team: 'Marketing Science · R-00450',
    location: 'Remote (US/Canada, excl. Quebec)',
    comp: 'US est. total comp ~$325k–$450k',
    compDetails: [
      'US base: $195,300–$270,400; Canada base: $182,800–$230,000 CAD',
      'US est. total: ~$325k–$450k; Canada est. total: ~$305k–$385k CAD',
    ],
    blurb:
      'Work out which marketing actually works, and where the next dollar should go.',
    intro:
      'Upstart reaches borrowers through direct mail, search, social, video, mobile, email, brand campaigns and partners. As its marketing measurement lead, you’ll answer what each channel really caused, how to share credit between them, and where next quarter’s budget should go. Marketing, finance and product leaders will rely on you to say when the evidence is strong enough to act.',
    whatYoullDo: [
      'Guide incrementality tests across channels, with the analysts who run them.',
      'Use causal inference when a clean test isn’t possible.',
      'Build the attribution approach, including channels like direct mail where nobody clicks.',
      'Turn results into budget recommendations, and mentor analysts.',
    ],
    whatWereLookingFor: [
      '8+ years in data science or a related quantitative role, much of it measuring marketing or growth spend.',
      'You’ve designed and analyzed incrementality tests, and know causal inference beyond A/B tests.',
      'You know marketing mix models and multi-touch attribution, and where each falls short.',
      'Strong Python and SQL.',
      'You have a track record of measurement work that changed how a marketing budget was spent.',
      'You communicate clearly with technical and non-technical people, and push back when the evidence doesn’t support the plan.',
      'You know when a result is solid enough to act on and when it needs another test.',
      'You can scope your own projects and run them end to end, even when things are unclear.',
      'A master’s or PhD in a quantitative field is a plus.',
    ],
    contactEmail: UPSTART_EMAIL,
    applicationUrl: 'https://grnh.se/4zgogvd61us',
    workArrangement: remote,
    sourceUrl:
      'https://careers.upstart.com/jobs/principal-data-scientist-marketing-measurement',
  },
]
