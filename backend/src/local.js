// Local-language search for Nearu.
//
// For each country: the language its local news is written in, and Google News's local edition (when one exists).
// For each language: the words local news uses for the incidents Nearu looks for.
// The city's own local name (e.g. "תל אביב" for Tel Aviv) is looked up once with Open-Meteo and saved.
//
// To add a country: add it to COUNTRIES with its language. To add a language: add its words to WORDS.

export const WORDS = {
  en: ['accident', 'crash', 'fire', 'flood', 'storm', 'power outage', 'blackout', 'strike', 'protest', 'evacuation', 'explosion', 'earthquake', 'shooting', 'closed'],
  he: ['תאונה', 'שריפה', 'הצפה', 'סערה', 'הפסקת חשמל', 'שביתה', 'הפגנה', 'פינוי', 'פיצוץ', 'רעידת אדמה', 'אזעקה', 'ירי', 'חסימה'],
  ar: ['حادث', 'حريق', 'فيضان', 'عاصفة', 'انقطاع الكهرباء', 'إضراب', 'احتجاج', 'إخلاء', 'انفجار', 'زلزال', 'إطلاق نار'],
  pl: ['wypadek', 'pożar', 'powódź', 'burza', 'awaria prądu', 'brak prądu', 'strajk', 'protest', 'ewakuacja', 'wybuch', 'utrudnienia', 'strzelanina'],
  pt: ['acidente', 'incêndio', 'inundação', 'tempestade', 'apagão', 'falta de luz', 'greve', 'protesto', 'evacuação', 'explosão', 'sismo', 'tiroteio'],
  es: ['accidente', 'incendio', 'inundación', 'tormenta', 'apagón', 'huelga', 'protesta', 'evacuación', 'explosión', 'terremoto', 'tiroteo', 'corte'],
  de: ['Unfall', 'Brand', 'Hochwasser', 'Unwetter', 'Stromausfall', 'Streik', 'Demonstration', 'Evakuierung', 'Explosion', 'Erdbeben', 'Schüsse', 'Sperrung'],
  fr: ['accident', 'incendie', 'inondation', 'tempête', "panne d'électricité", 'grève', 'manifestation', 'évacuation', 'explosion', 'séisme', 'fusillade'],
  it: ['incidente', 'incendio', 'alluvione', 'maltempo', 'blackout', 'sciopero', 'protesta', 'evacuazione', 'esplosione', 'terremoto', 'sparatoria'],
  nl: ['ongeluk', 'brand', 'overstroming', 'storm', 'stroomstoring', 'staking', 'demonstratie', 'evacuatie', 'explosie', 'aardbeving', 'schietpartij'],
  ja: ['事故', '火災', '洪水', '台風', '大雨', '停電', 'ストライキ', 'デモ', '避難', '爆発', '地震', '運休'],
  ko: ['사고', '화재', '홍수', '태풍', '폭우', '정전', '파업', '시위', '대피', '폭발', '지진'],
  zh: ['事故', '火灾', '洪水', '台风', '暴雨', '停电', '罢工', '抗议', '疏散', '爆炸', '地震'],
  'zh-TW': ['事故', '火災', '洪水', '颱風', '豪雨', '停電', '罷工', '抗議', '疏散', '爆炸', '地震'],
  ru: ['авария', 'пожар', 'наводнение', 'шторм', 'отключение электричества', 'забастовка', 'протест', 'эвакуация', 'взрыв', 'землетрясение', 'стрельба'],
  uk: ['аварія', 'пожежа', 'повінь', 'буря', 'знеструмлення', 'відключення світла', 'страйк', 'протест', 'евакуація', 'вибух', 'тривога', 'обстріл'],
  tr: ['kaza', 'yangın', 'sel', 'fırtına', 'elektrik kesintisi', 'grev', 'protesto', 'tahliye', 'patlama', 'deprem', 'silahlı saldırı'],
  cs: ['nehoda', 'požár', 'povodeň', 'bouře', 'výpadek proudu', 'stávka', 'protest', 'evakuace', 'výbuch', 'zemětřesení', 'střelba'],
  el: ['ατύχημα', 'φωτιά', 'πλημμύρα', 'καταιγίδα', 'διακοπή ρεύματος', 'απεργία', 'διαδήλωση', 'εκκένωση', 'έκρηξη', 'σεισμός'],
  sv: ['olycka', 'brand', 'översvämning', 'storm', 'strömavbrott', 'strejk', 'demonstration', 'evakuering', 'explosion', 'skottlossning'],
  da: ['ulykke', 'brand', 'oversvømmelse', 'storm', 'strømafbrydelse', 'strejke', 'demonstration', 'evakuering', 'eksplosion', 'skyderi'],
  no: ['ulykke', 'brann', 'flom', 'storm', 'strømbrudd', 'streik', 'demonstrasjon', 'evakuering', 'eksplosjon', 'skyting'],
  fi: ['onnettomuus', 'tulipalo', 'tulva', 'myrsky', 'sähkökatko', 'lakko', 'mielenosoitus', 'evakuointi', 'räjähdys', 'ammuskelu'],
  hu: ['baleset', 'tűz', 'árvíz', 'vihar', 'áramszünet', 'sztrájk', 'tüntetés', 'kiürítés', 'robbanás', 'földrengés', 'lövöldözés'],
  ro: ['accident', 'incendiu', 'inundație', 'furtună', 'pană de curent', 'grevă', 'protest', 'evacuare', 'explozie', 'cutremur'],
  th: ['อุบัติเหตุ', 'ไฟไหม้', 'น้ำท่วม', 'พายุ', 'ไฟดับ', 'ประท้วง', 'อพยพ', 'ระเบิด', 'แผ่นดินไหว', 'ยิง'],
  vi: ['tai nạn', 'hỏa hoạn', 'lũ lụt', 'bão', 'mất điện', 'đình công', 'biểu tình', 'sơ tán', 'nổ', 'động đất'],
  id: ['kecelakaan', 'kebakaran', 'banjir', 'badai', 'pemadaman listrik', 'mogok', 'demo', 'evakuasi', 'ledakan', 'gempa'],
  hi: ['दुर्घटना', 'आग', 'बाढ़', 'तूफान', 'बिजली गुल', 'हड़ताल', 'प्रदर्शन', 'निकासी', 'धमाका', 'भूकंप'],
};

// country code -> [news language, Google News local edition or null]
export const COUNTRIES = {
  // English-speaking (English search already covers these)
  US: ['en', 'US:en'], GB: ['en', 'GB:en'], IE: ['en', 'IE:en'], CA: ['en', 'CA:en'], AU: ['en', 'AU:en'], NZ: ['en', 'NZ:en'],
  ZA: ['en', 'ZA:en'], SG: ['en', 'SG:en'], PH: ['en', 'PH:en'], NG: ['en', 'NG:en'], KE: ['en', 'KE:en'], MT: ['en', null],
  // Middle East and North Africa
  IL: ['he', 'IL:he'], EG: ['ar', 'EG:ar'], SA: ['ar', 'SA:ar'], AE: ['ar', 'AE:ar'], LB: ['ar', 'LB:ar'], JO: ['ar', null],
  QA: ['ar', null], KW: ['ar', null], MA: ['fr', 'MA:fr'], TN: ['fr', null], TR: ['tr', 'TR:tr'],
  // Europe
  PL: ['pl', 'PL:pl'], PT: ['pt', 'PT:pt-150'], ES: ['es', 'ES:es'], DE: ['de', 'DE:de'], AT: ['de', 'AT:de'], CH: ['de', 'CH:de'],
  FR: ['fr', 'FR:fr'], BE: ['fr', 'BE:fr'], LU: ['fr', null], IT: ['it', 'IT:it'], NL: ['nl', 'NL:nl'], CZ: ['cs', 'CZ:cs'],
  GR: ['el', 'GR:el'], CY: ['el', null], SE: ['sv', 'SE:sv'], DK: ['da', null], NO: ['no', 'NO:no'], FI: ['fi', null],
  HU: ['hu', 'HU:hu'], RO: ['ro', 'RO:ro'], UA: ['uk', 'UA:uk'], RU: ['ru', 'RU:ru'],
  // Americas
  BR: ['pt', 'BR:pt-419'], MX: ['es', 'MX:es-419'], AR: ['es', 'AR:es-419'], CL: ['es', 'CL:es-419'], CO: ['es', 'CO:es-419'],
  PE: ['es', 'PE:es-419'],
  // Asia
  JP: ['ja', 'JP:ja'], KR: ['ko', 'KR:ko'], CN: ['zh', 'CN:zh-Hans'], TW: ['zh-TW', 'TW:zh-Hant'], HK: ['zh-TW', 'HK:zh-Hant'],
  TH: ['th', 'TH:th'], VN: ['vi', 'VN:vi'], ID: ['id', 'ID:id'], IN: ['hi', 'IN:hi'],
};

// What Open-Meteo calls each language when we ask for a city's local name.
const GEO_LANG = { 'zh-TW': 'zh' };

// Look up how the city is written locally. Returns { lang, name, gn, words }.
export async function localInfo(place, geocodeLocal) {
  const [lang, gn] = COUNTRIES[place.cc] || ['en', null];
  let name = place.name;
  if (lang !== 'en') {
    try { name = (await geocodeLocal(place.name, place.cc, GEO_LANG[lang] || lang.slice(0, 2))) || place.name; } catch {}
    // News uses the everyday short form: "תל אביב" rather than "תל אביב-יפו".
    const short = name.split(/\s*[-–,(]\s*/)[0].trim();
    if (short.length >= 2) name = short;
  }
  return { lang, gn, name, words: WORDS[lang] || WORDS.en };
}

export const coveredCountries = () => Object.keys(COUNTRIES).length;
export const localLanguageCountries = () => Object.values(COUNTRIES).filter(([l]) => l !== 'en').length;
