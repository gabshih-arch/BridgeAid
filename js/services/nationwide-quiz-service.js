export const nationwideQuizQuestions = [
  {
    id: 'needs',
    type: 'multi',
    labelKey: 'quizNeeds',
    options: [
      ['food', 'categoryFood'],
      ['health', 'categoryHealth'],
      ['education', 'categoryEducation'],
      ['jobs', 'categoryJobs'],
      ['shelter', 'categoryShelter'],
      ['benefits', 'categoryBenefits'],
      ['disability', 'categoryDisability'],
      ['veteran', 'categoryVeteran'],
      ['immigration', 'categoryImmigration'],
      ['internet', 'categoryInternet'],
      ['mental', 'categoryMental'],
      ['legal', 'categoryLegal']
    ]
  },
  {
    id: 'ageGroup',
    type: 'select',
    labelKey: 'quizAge',
    options: [
      ['under16', 'quizUnder16'],
      ['16to17', 'quiz16to17'],
      ['18to24', 'quiz18to24'],
      ['25to64', 'quiz25to64'],
      ['65plus', 'quiz65plus']
    ]
  },
  {
    id: 'status',
    type: 'select',
    labelKey: 'quizStatus',
    options: [
      ['citizen', 'quizCitizen'],
      ['eligibleNoncitizen', 'quizEligibleNoncitizen'],
      ['workAuthorized', 'quizWorkAuthorized'],
      ['other', 'quizOtherStatus'],
      ['unsure', 'unsure']
    ]
  },
  {
    id: 'lowIncome',
    type: 'yesNo',
    labelKey: 'quizLowIncome'
  },
  {
    id: 'usResident',
    type: 'yesNo',
    labelKey: 'quizUsResident'
  },
  {
    id: 'incarcerated',
    type: 'yesNo',
    labelKey: 'quizIncarcerated'
  },
  {
    id: 'medicare',
    type: 'yesNo',
    labelKey: 'quizMedicare'
  },
  {
    id: 'student',
    type: 'yesNo',
    labelKey: 'quizStudent'
  },
  {
    id: 'disabilityLongTerm',
    type: 'yesNo',
    labelKey: 'quizDisability'
  },
  {
    id: 'workHistory',
    type: 'yesNo',
    labelKey: 'quizWorkHistory'
  },
  {
    id: 'militaryRole',
    type: 'select',
    labelKey: 'quizMilitaryRole',
    options: [
      ['none', 'quizMilitaryNone'],
      ['active', 'quizMilitaryActive'],
      ['veteran', 'quizMilitaryVeteran'],
      ['dependent', 'quizMilitaryDependent']
    ]
  },
  {
    id: 'dishonorableDischarge',
    type: 'yesNo',
    labelKey: 'quizDishonorable'
  },
  {
    id: 'serviceCondition',
    type: 'yesNo',
    labelKey: 'quizServiceCondition'
  },
  {
    id: 'lifelinePath',
    type: 'select',
    labelKey: 'quizLifeline',
    options: [
      ['program', 'quizLifelineProgram'],
      ['income', 'quizLifelineIncome'],
      ['neither', 'quizNeither'],
      ['unsure', 'unsure']
    ]
  },
  {
    id: 'taxAgi',
    type: 'select',
    labelKey: 'quizTaxAgi',
    options: [
      ['atOrBelow', 'quizAgiAtOrBelow'],
      ['above', 'quizAgiAbove'],
      ['notFiling', 'quizNotFiling'],
      ['unsure', 'unsure']
    ]
  }
];

const checks = {
  'job-corps-application': answers => [
    ['ageGroup', ['16to17', '18to24'].includes(answers.ageGroup), 'quizReasonAge16to24'],
    ['lowIncome', answers.lowIncome === 'yes', 'quizReasonLowIncome'],
    ['status', ['citizen', 'eligibleNoncitizen', 'workAuthorized'].includes(answers.status), 'quizReasonApprovedStatus']
  ],
  'federal-student-aid-fafsa': answers => [
    ['student', answers.student === 'yes', 'quizReasonStudent'],
    ['status', ['citizen', 'eligibleNoncitizen'].includes(answers.status), 'quizReasonAidStatus']
  ],
  'healthcare-marketplace-application': answers => [
    ['usResident', answers.usResident === 'yes', 'quizReasonUsResident'],
    ['status', ['citizen', 'eligibleNoncitizen'].includes(answers.status), 'quizReasonMarketplaceStatus'],
    ['incarcerated', answers.incarcerated === 'no', 'quizReasonNotIncarcerated'],
    ['medicare', answers.medicare === 'no', 'quizReasonNoMedicare']
  ],
  'ssa-disability-online': answers => [
    ['disabilityLongTerm', answers.disabilityLongTerm === 'yes', 'quizReasonLongDisability'],
    ['workHistory', answers.workHistory === 'yes', 'quizReasonWorkHistory']
  ],
  'va-health-care-application': answers => [
    ['militaryRole', ['active', 'veteran'].includes(answers.militaryRole), 'quizReasonMilitary'],
    ['dishonorableDischarge', answers.dishonorableDischarge === 'no', 'quizReasonDischarge']
  ],
  'va-disability-claim': answers => [
    ['militaryRole', ['active', 'veteran'].includes(answers.militaryRole), 'quizReasonMilitary'],
    ['serviceCondition', answers.serviceCondition === 'yes', 'quizReasonServiceCondition']
  ],
  'va-education-benefits': answers => [
    ['militaryRole', ['active', 'veteran', 'dependent'].includes(answers.militaryRole), 'quizReasonMilitaryEducation']
  ],
  'lifeline-national-verifier': answers => [
    ['lifelinePath', ['program', 'income'].includes(answers.lifelinePath), 'quizReasonLifeline']
  ],
  'irs-free-file': answers => [
    ['taxAgi', answers.taxAgi === 'atOrBelow', 'quizReasonTaxAgi']
  ]
};

function answered(value) {
  return value !== undefined && value !== '' && value !== 'unsure';
}

export function evaluateNationwideResources(resources, answers = {}) {
  const needs = new Set(Array.isArray(answers.needs) ? answers.needs : []);
  return resources.map(resource => {
    const categoryMatch = !needs.size
      || needs.has(resource.category)
      || (resource.services || []).some(service => needs.has(service))
      || resource.category === 'all';
    const requirements = checks[resource.id]?.(answers) || [];
    const failed = requirements.filter(([field, pass]) => answered(answers[field]) && !pass);
    const passed = requirements.filter(([field, pass]) => answered(answers[field]) && pass);
    const unknown = requirements.filter(([field]) => !answered(answers[field]));
    const open = ['open', 'no_restrictions_listed'].includes(resource.eligibilityStatus);
    const status = failed.length
      ? 'unlikely'
      : requirements.length && !unknown.length
        ? 'likely'
        : open
          ? 'available'
          : 'possible';
    const score = (categoryMatch ? 100 : -100)
      + (status === 'likely' ? 60 : status === 'available' ? 45 : status === 'possible' ? 20 : -80)
      + passed.length * 10
      - unknown.length * 3;
    return {
      resource,
      status,
      score,
      categoryMatch,
      reasons: passed.map(([, , reason]) => reason),
      unknownFields: unknown.map(([field]) => field),
      failedFields: failed.map(([field]) => field)
    };
  })
    .filter(result => result.categoryMatch && result.status !== 'unlikely')
    .sort((left, right) => right.score - left.score
      || left.resource.name.localeCompare(right.resource.name, 'en', { sensitivity: 'base' }));
}
