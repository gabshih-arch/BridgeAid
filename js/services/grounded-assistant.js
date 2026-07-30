import { detectMessageLanguage, requestedLanguage } from '../localization.js';
import { normalizeResource, rankResources } from './resource-service.js?v=12';
import { localProgramForResource } from './local-eligibility-service.js?v=12';
import { resourceScheduleState } from './schedule-service.js';

const CATEGORY_TERMS = {
  food: ['food', 'meal', 'pantry', 'food bank', 'groceries', 'hungry', 'free lunch', 'free dinner', 'something to eat', 'comida', 'alimentos', 'despensa', 'banco de alimentos', 'hambre', 'tengo hambre', '食物', '食品', '食物银行', '免费餐', '吃饭', '饿', '没饭吃'],
  shelter: ['shelter', 'housing', 'sleep', 'rent', 'eviction', 'homeless', 'place to stay', 'refugio', 'alojamiento', 'vivienda', 'alquiler', 'desalojo', 'sin hogar', '住宿', '住所', '住房', '房租', '无家可归', '没地方住'],
  safe: ['safe place', 'domestic violence', 'abuse', 'lugar seguro', 'violencia', '安全场所', '家暴'],
  health: ['health', 'clinic', 'doctor', 'medical', 'medicine', 'prescription', 'hospital', 'salud', 'clínica', 'médico', 'médica', 'medicina', 'receta', 'atención médica', '医疗', '诊所', '医生', '药', '处方', '看病'],
  mental: ['mental', 'counseling', 'therapy', 'salud mental', 'terapia', '心理', '咨询'],
  hygiene: ['shower', 'laundry', 'hygiene', 'ducha', 'lavandería', '淋浴', '洗衣'],
  transport: ['bus', 'ride', 'transport', 'autobús', 'transporte', '公交', '交通'],
  benefits: ['benefits', 'snap', 'ebt', 'medicaid', 'cash assistance', 'utility help', 'bills', 'electric bill', 'low income', 'no money', 'beneficios', 'cupones', 'facturas', 'ingresos bajos', 'sin dinero', '福利', '补助', '医保', '粮食券', '水电费', '低收入', '没钱'],
  jobs: ['job', 'work', 'employment', 'empleo', 'trabajo', '工作', '就业'],
  education: ['school', 'college', 'student', 'scholarship', 'education', 'escuela', 'universidad', 'estudiante', 'beca', '教育', '学校', '大学', '奖学金'],
  family: ['childcare', 'child care', 'family', 'daycare', 'familia', 'guardería', '家庭', '托儿', '儿童'],
  disability: ['disability', 'disabled', 'ssi', 'ssdi', 'discapacidad', '残障', '残疾'],
  veteran: ['veteran', 'military', 'veterano', 'militar', '退伍军人', '军人'],
  internet: ['internet', 'wifi', 'computer', 'phone service', 'computadora', 'teléfono', '网络', '电脑', '电话服务'],
  legal: ['legal', 'lawyer', 'attorney', 'immigration', 'visa', 'citizenship', 'deportation', 'asylum', 'court', 'abogado', 'inmigración', 'ciudadanía', 'tribunal', '法律', '律师', '移民', '签证', '庇护', '公民', '法院']
};

const CATEGORY_LABEL_KEYS = {
  food: 'categoryFood',
  shelter: 'categoryShelter',
  safe: 'categorySafe',
  health: 'categoryHealth',
  mental: 'categoryMental',
  hygiene: 'categoryHygiene',
  transport: 'categoryTransport',
  benefits: 'categoryBenefits',
  jobs: 'categoryJobs',
  education: 'categoryEducation',
  family: 'categoryFamily',
  disability: 'categoryDisability',
  veteran: 'categoryVeteran',
  internet: 'categoryInternet',
  legal: 'categoryLegal'
};

function normalizedText(value) {
  return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

export function assistantIntent(message) {
  const value = normalizedText(message);
  if (/^(?:hi|hello|hey|hola|buenos dias|buenas|你好|您好|嗨)[!,. ]*$/.test(value)) return 'greeting';
  if (/^(?:thanks|thank you|thx|gracias|muchas gracias|谢谢|感谢|多谢)[!,. ]*$/.test(value)) return 'thanks';
  if (/why (?:this|that|recommend)|why is .* best|por que (?:este|ese|recom)|为什么(?:推荐|选|是)|为何推荐/.test(value)) return 'reason';
  if (/phone|call|contact|email|number|numero|telefono|contactar|llamar|telefono|电话|联系|邮箱|号码/.test(value)) return 'contact';
  if (/which (?:one|is)|best|closest|nearer|compare|recommend|good option|mejor|mas cerca|compar|recomiend|哪个|最好|最近|比较|推荐|合适/.test(value)) return 'compare';
  if (/eligible|eligibility|qualif|income|access|can i (?:use|get|receive)|accepting|walk.?in|elegib|requisito|puedo (?:acceder|recibir)|资格|符合|可以.*(?:使用|获得|去|申请)|能否|能不能/.test(value)) return 'eligibility';
  if (/apply|application|register|registration|sign up|form|document|how (?:can|do) i get|solicitar|inscrib|registr|documento|como (?:puedo|hago)|申请|登记|表格|材料|证件|怎么办理|如何获得/.test(value)) return 'registration';
  if (/hour|open|close|today|tonight|tomorrow|weekend|when|horario|abiert|cerrad|hoy|manana|时间|营业|开放|今天|明天|周末/.test(value)) return 'hours';
  if (/address|where|direction|route|walk|drive|transit|direccion|donde|caminar|地址|哪里|路线|步行|开车|公交/.test(value)) return 'location';
  return 'resources';
}

export function assistantNeedsLiveSearch(message) {
  const value = normalizedText(message);
  return /open now|open today|available now|today|tonight|right now|currently open|walk.?in|same day|abierto ahora|abierto hoy|disponible hoy|ahora mismo|今天|现在|今晚|目前开|正在营业|当天|无需预约/.test(value);
}

export function assistantCategory(message) {
  const value = normalizedText(message);
  const direct = Object.entries(CATEGORY_TERMS)
    .find(([, terms]) => terms.some(term => value.includes(normalizedText(term))))?.[0];
  if (direct) return direct;
  const tokens = value.split(/[^a-z0-9]+/).filter(token => token.length >= 4);
  return Object.entries(CATEGORY_TERMS).find(([, terms]) => terms.some(term => {
    const normalized = normalizedText(term);
    return !normalized.includes(' ')
      && normalized.length >= 4
      && tokens.some(token => editDistanceAtMostOne(token, normalized));
  }))?.[0] || '';
}

function editDistanceAtMostOne(left, right) {
  if (left === right) return true;
  if (Math.abs(left.length - right.length) > 1) return false;
  if (left.length === right.length) {
    const different = [...left].map((character, index) => character === right[index] ? -1 : index).filter(index => index >= 0);
    if (different.length === 2
      && different[1] === different[0] + 1
      && left[different[0]] === right[different[1]]
      && left[different[1]] === right[different[0]]) return true;
  }
  let mismatches = 0;
  for (let i = 0, j = 0; i < left.length && j < right.length;) {
    if (left[i] === right[j]) {
      i += 1;
      j += 1;
      continue;
    }
    mismatches += 1;
    if (mismatches > 1) return false;
    if (left.length > right.length) i += 1;
    else if (right.length > left.length) j += 1;
    else {
      i += 1;
      j += 1;
    }
  }
  return true;
}

export function locationFromMessage(message) {
  const value = String(message || '')
    .trim()
    .replace(/\b(?:in|en)\s+(?:english|spanish|simplified chinese|chinese|ingl[eé]s|espa(?:ñ|n)ol|chino simplificado|chino)\b[,.]?/gi, ' ');
  const zip = value.match(/\b\d{5}(?:-\d{4})?\b/);
  if (zip) return zip[0];
  const latin = value.match(/\b(?:near|in|around|en|cerca de)\s+([A-Za-zÀ-ÿ .'-]+(?:,\s*[A-Z]{2})?)\s*[?.!]?$/i);
  if (latin) return latin[1].trim();
  const chinese = value.match(/(?:在|附近|靠近)([\u3400-\u9fffA-Za-z0-9 ,.-]{2,30})(?:找|的|附近|$)/);
  return chinese?.[1]?.trim() || '';
}

function referencedResource(message, resources, context) {
  const value = normalizedText(message);
  const byId = new Map(resources.map(resource => [String(resource.id), resource]));
  const named = resources.find(resource => {
    const name = normalizedText(resource.name);
    return name.length >= 4 && value.includes(name);
  });
  if (named) return named;

  const ordinal = /\b(?:first|1st|primero|primera)\b|第一个|第一家/.test(value) ? 0
    : /\b(?:second|2nd|segundo|segunda)\b|第二个|第二家/.test(value) ? 1
      : /\b(?:third|3rd|tercero|tercera)\b|第三个|第三家/.test(value) ? 2
        : -1;
  if (ordinal >= 0) {
    const id = context.recommendationIds?.[ordinal];
    if (id && byId.has(String(id))) return byId.get(String(id));
  }
  if (/\b(?:it|that one|this one|ese|esa|este|esta)\b|这个|那个|它/.test(value)) {
    return byId.get(String(context.resourceId || '')) || null;
  }
  return null;
}

function usefulResources(resources, category, language, { prioritizeOpen = false } = {}) {
  const normalized = resources.map(resource => normalizeResource(resource, language));
  const matches = category
    ? normalized.filter(resource => resource.category === category || resource.services.includes(category) || resource.category === 'all')
    : normalized;
  const ranked = rankResources(matches, { categories: category ? [category] : [] });
  return ranked.sort((left, right) => {
    const leftSchedule = resourceScheduleState(left);
    const rightSchedule = resourceScheduleState(right);
    const practicalScore = resource => (
      Number(Boolean(resource.phone || resource.officialWebsite || resource.website)) * 8
      + Number(resource.localEligibilityVerified) * 6
      + Number(resource.address) * 4
      + (Number.isFinite(resource.distance) ? Math.max(0, 10 - resource.distance) : 0)
    );
    return (prioritizeOpen ? Number(rightSchedule.openNow) - Number(leftSchedule.openNow) : 0)
      || (prioritizeOpen ? Number(rightSchedule.availableToday) - Number(leftSchedule.availableToday) : 0)
      || practicalScore(right) - practicalScore(left)
      || (leftSchedule.minutesUntilOpen ?? Number.POSITIVE_INFINITY)
        - (rightSchedule.minutesUntilOpen ?? Number.POSITIVE_INFINITY);
  }).slice(0, 3);
}

function hasCurrentPublishedHours(resource) {
  return resource.onlineAlwaysAvailable === true
    || typeof resource.providerOpenNow === 'boolean'
    || ['live_provider_check', 'verified_from_official_source'].includes(resource.scheduleVerificationStatus);
}

function recommendationDetails(resource, category, tr) {
  const schedule = resourceScheduleState(resource);
  const status = schedule.openNow
    ? tr('assistantStatusOpen')
    : schedule.availableToday
      ? tr('assistantStatusToday')
      : tr('assistantStatusConfirm');
  const distance = Number.isFinite(resource.distance)
    ? tr('assistantDistanceAway', { distance: `${resource.distance.toFixed(1)} mi` })
    : '';
  const categoryLabel = tr(CATEGORY_LABEL_KEYS[category] || 'categoryAll');
  const action = resource.phone
    ? tr('assistantNextCall')
    : resource.registrationUrl || resource.applicationLinks.length
      ? tr('assistantNextApply')
      : tr('assistantNextWebsite');
  return { status, distance, categoryLabel, action };
}

export function answerGroundedAssistant({
  message,
  selectedLanguage,
  languageExplicit = false,
  currentLocation = '',
  resources = [],
  context = {},
  liveSearchVerified = true,
  selectedResource = null,
  translate
}) {
  const requested = requestedLanguage(message);
  const language = requested || detectMessageLanguage(message, context.language || selectedLanguage) || context.language || selectedLanguage;
  const intent = assistantIntent(message);
  const timeSensitive = assistantNeedsLiveSearch(message);
  const mentionedResource = referencedResource(message, resources, context);
  const category = assistantCategory(message) || mentionedResource?.category || context.category || '';
  const location = locationFromMessage(message) || currentLocation || context.location || '';
  const tr = (key, variables) => translate(language, key, variables);
  const nextContext = { ...context, category, location, intent, language };

  if (intent === 'greeting') {
    return { language, context: nextContext, text: tr('assistantFriendlyGreeting'), recommendations: [] };
  }
  if (intent === 'thanks') {
    return { language, context: nextContext, text: tr('assistantFriendlyThanks'), recommendations: [] };
  }

  if (timeSensitive && !liveSearchVerified) {
    return { language, context: nextContext, text: tr('assistantLiveVerificationUnavailable'), recommendations: [] };
  }

  if (requested && !assistantCategory(message) && intent === 'resources') {
    return { language, context: nextContext, text: tr('chatLanguageChanged'), recommendations: [] };
  }
  if (!location) return { language, context: nextContext, text: tr('assistantNeedLocationFriendly'), recommendations: [], followUp: 'location' };
  if (!category && intent === 'resources') return { language, context: nextContext, text: tr('assistantNeedNeedFriendly'), recommendations: [], followUp: 'need' };

  const recommended = usefulResources(resources, category, language, { prioritizeOpen: timeSensitive });
  const chosenSource = mentionedResource || selectedResource || recommended[0];
  const chosen = chosenSource ? normalizeResource(chosenSource, language) : null;
  if (!chosen) return { language, context: nextContext, text: tr('assistantNoVerified'), recommendations: [] };
  nextContext.resourceId = chosen.id;
  nextContext.recommendationIds = recommended.map(resource => resource.id);

  if (intent === 'reason') {
    const details = recommendationDetails(chosen, category || chosen.category, tr);
    return {
      language,
      context: nextContext,
      text: tr('assistantWhyRecommended', {
        program: chosen.name,
        category: details.categoryLabel,
        distance: details.distance,
        status: details.status,
        action: details.action
      }),
      recommendations: [chosen]
    };
  }

  if (intent === 'hours') {
    if (timeSensitive) {
      const open = recommended.filter(resource => hasCurrentPublishedHours(resource) && resourceScheduleState(resource).openNow);
      return {
        language,
        context: nextContext,
        text: open.length
          ? tr('assistantOpenNowFound', { count: open.length, location })
          : tr('assistantNoOpenNowVerified', { location }),
        recommendations: open.length ? open : recommended
      };
    }
    const schedule = resourceScheduleState(chosen);
    return {
      language,
      context: nextContext,
      text: schedule.code !== 'hours_not_listed'
        ? tr('assistantHoursKnown', { program: chosen.name })
        : tr('assistantHoursUnknown'),
      recommendations: [chosen]
    };
  }
  if (intent === 'eligibility') {
    const local = localProgramForResource(chosen, location);
    return {
      language,
      context: nextContext,
      text: local?.localEligibilityVerified
        ? tr('assistantEligibilityKnown', { program: chosen.name })
        : tr('assistantEligibilityNotPublished', { program: chosen.name }),
      recommendations: [chosen],
      action: 'eligibility'
    };
  }
  if (intent === 'registration') {
    const canApply = Boolean(chosen.registrationUrl || chosen.applicationLinks.length || chosen.phone || chosen.address);
    return {
      language,
      context: nextContext,
      text: canApply
        ? `${tr('registrationReview')} ${tr('registrationNeverSubmit')}`
        : tr('assistantApplyUnknown'),
      recommendations: [chosen],
      action: 'registration'
    };
  }
  if (intent === 'location') {
    return {
      language,
      context: nextContext,
      text: chosen.address
        ? tr('assistantLocationKnown', { program: chosen.name, address: chosen.address })
        : tr('addressUnavailable'),
      recommendations: [chosen]
    };
  }
  if (intent === 'contact') {
    return {
      language,
      context: nextContext,
      text: chosen.phone
        ? tr('assistantContactKnown', { program: chosen.name, phone: chosen.phone })
        : tr('assistantContactUnknown', { program: chosen.name }),
      recommendations: [chosen]
    };
  }
  if (intent === 'compare') {
    return {
      language,
      context: nextContext,
      text: tr('assistantCompare', { count: recommended.length, location }),
      recommendations: recommended
    };
  }
  if (timeSensitive) {
    const open = recommended.filter(resource => hasCurrentPublishedHours(resource) && resourceScheduleState(resource).openNow);
    return {
      language,
      context: nextContext,
      text: open.length
        ? tr('assistantOpenNowFound', { count: open.length, location })
        : tr('assistantNoOpenNowVerified', { location }),
      recommendations: open.length ? open : recommended
    };
  }
  return {
    language,
    context: nextContext,
    text: (() => {
      const details = recommendationDetails(chosen, category || chosen.category, tr);
      return tr('assistantSmartFound', {
        program: chosen.name,
        category: details.categoryLabel,
        location,
        distance: details.distance,
        status: details.status,
        action: details.action,
        count: Math.max(0, recommended.length - 1)
      });
    })(),
    recommendations: recommended
  };
}
