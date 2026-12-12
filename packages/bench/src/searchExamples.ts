/**
 * Searches to try in a playground, one group per language of the dataset. Each shows one thing
 * search does: accents typed or not, a half-typed word, a piece of a word, words in a row, text
 * without spaces. `both` marks a query found in task titles and in comments: the tasks found by
 * their title come first, then the tasks found through their comments.
 */
export type SearchExample = { query: string; note: string; both?: boolean };
export type SearchExampleGroup = { language: string; examples: SearchExample[] };

export const SEARCH_EXAMPLES: SearchExampleGroup[] = [
  {
    language: 'Tags & phones (arrays)',
    examples: [
      { query: 'hotfix', note: 'a tag' },
      { query: 'review', note: 'a word of the tag “needs review”' },
      { query: 'gress', note: 'a piece of the tag “regression”' },
      { query: 'khach hang', note: 'without accents: the tag “khách hàng”' },
      { query: '849', note: 'digits only: “+84 9…” phones' },
      { query: '+33 6', note: 'spaces and “+” are dropped: “+33 6 …” phones' },
    ],
  },
  {
    language: 'Cleanup (comments)',
    examples: [
      { query: 'ci.example.com', note: 'a link is indexed as its host: “https://ci.example.com/builds/…”' },
      { query: 'soooooooo', note: 'a stretched word, however long: “Sooooo much faster”' },
    ],
  },
  {
    language: 'English',
    examples: [
      { query: 'cache', note: 'a word of the title' },
      { query: 'websoc', note: 'a half-typed word' },
      { query: 'nboard', note: 'a piece of a word: “onboarding”' },
      { query: 'last release', note: 'words in a row, in comments' },
      { query: 'test', note: '“Test …” titles, then “Needs a test” comments', both: true },
    ],
  },
  {
    language: 'Français',
    examples: [
      { query: 'echeance', note: 'without accents: “échéance”' },
      { query: 'nouvelle version', note: 'words in a row, in comments' },
      { query: 'corriger', note: '“Corriger …” titles, then “Il reste à corriger …”', both: true },
    ],
  },
  {
    language: 'Deutsch',
    examples: [
      { query: 'ubersetzung', note: 'without the umlaut: “Übersetzung”' },
      { query: 'bildgröße', note: '“ß” is a letter of its own: `bildgrosse` finds nothing' },
      { query: 'prufen', note: '“… prüfen” titles, then “Bitte noch einmal prüfen”', both: true },
    ],
  },
  {
    language: 'Tiếng Việt',
    examples: [
      { query: 'dang nhap', note: 'without accents, words in a row: “đăng nhập”' },
      { query: 'dangnhap', note: 'no space: a piece of the title' },
      { query: 'sua', note: '“Sửa lỗi …” titles, then “Đã sửa xong …”', both: true },
    ],
  },
  {
    language: 'Español',
    examples: [
      { query: 'configuracion', note: 'without accents: “configuración”' },
      { query: 'figuracion', note: 'a piece of a word' },
      { query: 'revis', note: '“Revisar …” titles, then “Revisado, …”', both: true },
    ],
  },
  {
    language: 'Português',
    examples: [
      { query: 'opcoes', note: 'without accents: “opções”' },
      { query: 'pagina opcoes', note: 'both words, not in a row (“de” between)' },
      { query: 'regrediu', note: 'a comment only' },
    ],
  },
  {
    language: '中文',
    examples: [
      { query: '登录', note: 'a word inside a sentence written without spaces' },
      { query: '修复登录', note: 'characters in a row: a phrase' },
      { query: '修复', note: '“修复…” titles, then “已经修复…” comments', both: true },
    ],
  },
  {
    language: '日本語',
    examples: [
      { query: 'アップ', note: 'inside “画像アップロード”' },
      { query: 'ログイン画面', note: 'kana and kanji in a row' },
      { query: '修正', note: '“…を修正” titles, then “修正しました…”', both: true },
    ],
  },
  {
    language: '한국어',
    examples: [
      { query: '로그인', note: 'a word: Korean has spaces' },
      { query: '업로드', note: 'a word inside “이미지 업로드”' },
      { query: '수정', note: '“… 수정” titles, then “수정했습니다…”', both: true },
    ],
  },
  {
    language: 'ไทย',
    examples: [
      { query: 'เข้าสู่ระบบ', note: 'a word inside a sentence, with its vowel and tone marks' },
      { query: 'โหมดมืด', note: 'characters in a row' },
      { query: 'แก้ไข', note: '“แก้ไข…” titles, then “แก้ไขแล้ว…” comments', both: true },
    ],
  },
  {
    language: 'ລາວ',
    examples: [
      { query: 'ເຂົ້າສູ່ລະບົບ', note: 'a word inside a sentence' },
      { query: 'ແກ້ໄຂ', note: '“ແກ້ໄຂ…” titles, then “ແກ້ໄຂແລ້ວ…” comments', both: true },
    ],
  },
  {
    language: 'ខ្មែរ',
    examples: [
      { query: 'ចូលប្រព័ន្ធ', note: 'a word inside a sentence' },
      { query: 'ពិនិត្យ', note: '“ពិនិត្យ…” titles, then “…សូមពិនិត្យ…” comments', both: true },
    ],
  },
];
