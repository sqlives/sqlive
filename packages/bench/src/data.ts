import { defineCollection, t } from 'sqlive';
import type { DocOf, IndexDef, SearchField } from 'sqlive';

/**
 * The bench dataset: an issue tracker. Tasks are listed by latest activity and filtered every way a
 * real list is — an equality on an indexed column, an IN over several values, a nullable reference,
 * and arrays of ids. A new comment moves its task to the top of the list.
 */
export const PROJECT_ID = 1;

export type Named = { id: number; name: string };

export const STATUSES = ['open', 'in_progress', 'review', 'done'] as const;
export type Status = (typeof STATUSES)[number];
export const PRIORITIES = [0, 1, 2, 3] as const;
export const PRIORITY_NAMES = ['low', 'normal', 'high', 'urgent'];

export const USERS: Named[] = [
  { id: 1, name: 'Ada' },
  { id: 2, name: 'Linus' },
  { id: 3, name: 'Grace' },
  { id: 4, name: 'Ken' },
  { id: 5, name: 'Barbara' },
  { id: 6, name: 'Dennis' },
];

export const MILESTONES: Named[] = [
  { id: 1, name: 'v1.0' },
  { id: 2, name: 'v1.1' },
  { id: 3, name: 'v2.0' },
  { id: 4, name: 'backlog' },
];

export const LABELS: Named[] = [
  { id: 1, name: 'bug' },
  { id: 2, name: 'feature' },
  { id: 3, name: 'docs' },
  { id: 4, name: 'perf' },
  { id: 5, name: 'security' },
  { id: 6, name: 'ux' },
  { id: 7, name: 'infra' },
  { id: 8, name: 'wontfix' },
];

export const nameOf = (list: Named[], id: number | null | undefined) => list.find((item) => item.id === id)?.name;

const LIST = ['project_id', 'archived', 'updated_at'];

/**
 * Index sets to compare. `list` is the list's own index and nothing else: every filter is checked
 * row by row through the JSON. `columns` adds an index per single-value filter, `full` also one per
 * array filter: what makes those filters cheap to read is what each write then has to pay for.
 */
const COLUMNS: IndexDef[] = [
  LIST,
  ['project_id', 'archived', 'status', 'updated_at'],
  ['project_id', 'archived', 'assignee_id', 'updated_at'],
  ['project_id', 'archived', 'milestone_id', 'updated_at'],
];
export const TASK_INDEXES: Record<'list' | 'columns' | 'full', IndexDef[]> = {
  list: [LIST],
  columns: COLUMNS,
  full: [
    ...COLUMNS,
    { path: 'label_ids', multi: true, orderBy: LIST },
    { path: 'watcher_ids', multi: true, orderBy: LIST },
  ],
};
export type IndexSet = keyof typeof TASK_INDEXES;

/**
 * Full-text search fields. The title is short, so it also gets a substring index (`nboard` finds
 * "onboarding"); the comment text is matched by words only. Off with `{ search: false }`, to see
 * what keeping the FTS indexes costs each write.
 */
export const TASK_SEARCH: Record<string, SearchField> = { title: { weight: 5, match: 'both' }, last_comment: 1 };
export const COMMENT_SEARCH: Record<string, SearchField> = { body: 1 };
export type SchemaOptions = { search?: boolean };

/** Integer keys are the rowid. Fields no index names live in the document alone. */
export const taskSchemaWith = (indexes: IndexSet, { search = true }: SchemaOptions = {}) =>
  defineCollection({
    fields: {
      id: t.int(),
      project_id: t.int(),
      archived: t.boolean(),
      updated_at: t.int(),
      title: t.string(),
      status: t.string<Status>(),
      priority: t.int(),
      unread: t.boolean(),
      assignee_id: t.int().nullable(),
      milestone_id: t.int().nullable(),
      label_ids: t.array(t.int()),
      watcher_ids: t.array(t.int()),
      comment_count: t.int(),
      last_comment: t.string(),
    },
    primaryKey: 'id',
    indexes: TASK_INDEXES[indexes],
    ...(search ? { search: TASK_SEARCH } : {}),
  });
export const taskSchema = taskSchemaWith('full');
export type Task = DocOf<typeof taskSchema>;

export const commentSchemaWith = ({ search = true }: SchemaOptions = {}) =>
  defineCollection({
    fields: { id: t.int(), task_id: t.int(), created_at: t.int(), author_id: t.int(), body: t.string() },
    primaryKey: 'id',
    indexes: [['task_id', 'created_at']],
    ...(search ? { search: COMMENT_SEARCH } : {}),
  });
export const commentSchema = commentSchemaWith();
export type Comment = DocOf<typeof commentSchema>;

export const collectionsWith = (indexes: IndexSet, options: SchemaOptions = {}) => ({
  tasks: taskSchemaWith(indexes, options),
  comments: commentSchemaWith(options),
});
export const collections = collectionsWith('full');
export type Collections = typeof collections;

/** Latest activity first. The primary key breaks ties, so the order is total. */
export const TASK_SORT = [{ updated_at: 'desc' as const }];
export const COMMENT_SORT = [{ created_at: 'desc' as const }];

/**
 * The words a task is written in. Half the tasks are in English; the rest in languages whose
 * accents search has to fold away (`echeance` finds "échéance", `dang nhap` "đăng nhập"), or
 * written without spaces between words (Chinese, Japanese, Thai, Lao, Khmer), or Korean. The
 * German set also holds `ß` ("Bildgröße"), which search keeps as it is. Each language has a word
 * in both its titles and its comments (`sua`, `修复`…), for searches that find a task both ways.
 */
type Locale = {
  code: string;
  verbs: string[];
  nouns: string[];
  title: (verb: string, noun: string) => string;
  remarks: string[];
};
const before = (verb: string, noun: string) => `${verb} ${noun}`;
const joined = (verb: string, noun: string) => `${verb}${noun}`;

const ENGLISH: Locale = {
  code: 'en',
  verbs: ['Fix', 'Add', 'Remove', 'Refactor', 'Speed up', 'Document', 'Test', 'Redesign', 'Investigate', 'Migrate'],
  nouns: [
    'login flow',
    'search index',
    'export to CSV',
    'dark mode',
    'websocket reconnect',
    'image upload',
    'billing page',
    'rate limiter',
    'onboarding',
    'cache invalidation',
    'date picker',
    'audit log',
  ],
  title: before,
  remarks: [
    'Can reproduce on main.',
    'Looks good to me.',
    'This regressed in the last release.',
    'Needs a test before we merge.',
    'I will pick this up tomorrow.',
    'Blocked on the API change.',
    'Is this still relevant?',
    'Pushed a fix, please take another look.',
    'Customers keep asking about this one.',
    'Moving to the next milestone.',
  ],
};

const OTHERS: Locale[] = [
  {
    code: 'fr',
    verbs: ['Corriger', 'Ajouter', 'Supprimer', 'Accélérer', 'Documenter', 'Tester'],
    nouns: [
      'l’échéance du rapport',
      'la page de facturation',
      'l’export en CSV',
      'le mode sombre',
      'la reconnexion WebSocket',
      'le sélecteur de date',
    ],
    title: before,
    remarks: [
      'Je peux reproduire sur main.',
      'Ça me paraît bien.',
      'Régression depuis la dernière version.',
      'Il faut un test avant de fusionner.',
      'Le déploiement de la nouvelle version est bloqué.',
      'Il reste à corriger le message d’erreur.',
    ],
  },
  {
    code: 'de',
    verbs: ['prüfen', 'korrigieren', 'beschleunigen', 'entfernen', 'überarbeiten', 'hinzufügen'],
    nouns: ['Anmeldung', 'Übersetzung im Menü', 'Suchindex', 'Rechnungsseite', 'Bildgröße', 'Datumsauswahl'],
    title: (verb, noun) => `${noun} ${verb}`,
    remarks: [
      'Kann ich auf main reproduzieren.',
      'Sieht gut aus, danke.',
      'Seit dem letzten Release kaputt.',
      'Braucht noch einen Test, bevor wir mergen.',
      'Wartet auf die Änderung der API.',
      'Bitte noch einmal prüfen.',
    ],
  },
  {
    code: 'vi',
    verbs: ['Sửa lỗi', 'Thêm', 'Xoá', 'Tăng tốc', 'Viết tài liệu cho', 'Kiểm thử'],
    nouns: ['đăng nhập', 'trang thanh toán', 'xuất file CSV', 'chế độ tối', 'tải ảnh lên', 'bộ chọn ngày'],
    title: before,
    remarks: [
      'Mình tái hiện được trên main.',
      'Ổn rồi, cảm ơn nhé.',
      'Lỗi này có từ bản phát hành trước.',
      'Cần thêm test trước khi merge.',
      'Đã sửa xong, nhờ kiểm tra lại.',
      'Khách hàng hỏi về lỗi này suốt.',
    ],
  },
  {
    code: 'es',
    verbs: ['Corregir', 'Añadir', 'Eliminar', 'Revisar', 'Acelerar', 'Documentar'],
    nouns: [
      'la configuración del año',
      'el menú de búsqueda',
      'la página de facturación',
      'la exportación a CSV',
      'el inicio de sesión',
      'el selector de fecha',
    ],
    title: before,
    remarks: [
      'Se puede reproducir en main.',
      'Revisado, me parece bien.',
      'Esto falla desde la última versión.',
      'Falta una prueba antes de fusionar.',
      'Bloqueado por el cambio de la API.',
      'La señal del menú falla.',
    ],
  },
  {
    code: 'pt',
    verbs: ['Corrigir', 'Adicionar', 'Remover', 'Atualizar', 'Acelerar', 'Revisar'],
    nouns: [
      'a página de opções',
      'a exportação para CSV',
      'o início de sessão',
      'a configuração de preços',
      'o envio de imagens',
      'a seleção de data',
    ],
    title: before,
    remarks: [
      'Consigo reproduzir na main.',
      'Parece bom para mim.',
      'Isto regrediu na última versão.',
      'Precisa de um teste antes do merge.',
      'Revisão feita, podem olhar de novo.',
      'Os clientes perguntam muito sobre isto.',
    ],
  },
  {
    code: 'zh',
    verbs: ['修复', '添加', '删除', '优化', '测试', '重构'],
    nouns: ['登录流程', '搜索索引', '导出功能', '深色模式', '图片上传', '账单页面'],
    title: joined,
    remarks: [
      '在主分支上可以复现。',
      '看起来没问题。',
      '上个版本开始出现这个问题。',
      '合并前需要补充测试。',
      '已经修复，请再看一下。',
      '客户一直在问这个问题。',
    ],
  },
  {
    code: 'ja',
    verbs: ['修正', '追加', '削除', '高速化', '確認', '改善'],
    nouns: ['ログイン画面', '検索インデックス', 'CSVエクスポート', 'ダークモード', '画像アップロード', '請求ページ'],
    title: (verb, noun) => `${noun}を${verb}`,
    remarks: [
      'mainで再現できます。',
      '問題なさそうです。',
      '前回のリリースから壊れています。',
      'マージ前にテストが必要です。',
      '修正しました、もう一度確認してください。',
      'お客様からよく聞かれます。',
    ],
  },
  {
    code: 'ko',
    verbs: ['수정', '추가', '삭제', '개선', '테스트', '검토'],
    nouns: ['로그인 화면', '검색 색인', 'CSV 내보내기', '다크 모드', '이미지 업로드', '결제 페이지'],
    title: (verb, noun) => `${noun} ${verb}`,
    remarks: [
      'main에서 재현됩니다.',
      '좋아 보여요.',
      '지난 릴리스부터 고장났어요.',
      '머지 전에 테스트가 필요해요.',
      '수정했습니다, 다시 확인 부탁드려요.',
      '고객들이 계속 문의합니다.',
    ],
  },
  {
    code: 'th',
    verbs: ['แก้ไข', 'เพิ่ม', 'ลบ', 'ปรับปรุง', 'ทดสอบ', 'ตรวจสอบ'],
    nouns: ['ระบบเข้าสู่ระบบ', 'หน้าชำระเงิน', 'การส่งออกไฟล์', 'โหมดมืด', 'การอัปโหลดรูปภาพ', 'ตัวเลือกวันที่'],
    title: joined,
    remarks: [
      'ทำซ้ำได้บน main',
      'ดูดีแล้วครับ',
      'เสียตั้งแต่รุ่นก่อน',
      'ต้องมีการทดสอบก่อนรวมโค้ด',
      'แก้ไขแล้ว ช่วยตรวจสอบอีกครั้ง',
      'ลูกค้าถามเรื่องนี้บ่อยมาก',
    ],
  },
  {
    code: 'lo',
    verbs: ['ແກ້ໄຂ', 'ເພີ່ມ', 'ລຶບ', 'ປັບປຸງ', 'ທົດສອບ', 'ກວດສອບ'],
    nouns: ['ການເຂົ້າສູ່ລະບົບ', 'ໜ້າຊຳລະເງິນ', 'ການສົ່ງອອກໄຟລ໌', 'ໂໝດມືດ', 'ການອັບໂຫລດຮູບ', 'ຕົວເລືອກວັນທີ'],
    title: joined,
    remarks: [
      'ເຮັດຊ້ຳໄດ້ໃນ main',
      'ເບິ່ງແລ້ວດີ',
      'ເສຍຕັ້ງແຕ່ລຸ້ນກ່ອນ',
      'ຕ້ອງມີການທົດສອບກ່ອນ',
      'ແກ້ໄຂແລ້ວ ກະລຸນາກວດອີກຄັ້ງ',
      'ລູກຄ້າຖາມເລື່ອງນີ້ເລື້ອຍໆ',
    ],
  },
  {
    code: 'km',
    verbs: ['កែ', 'បន្ថែម', 'លុប', 'កែលម្អ', 'សាកល្បង', 'ពិនិត្យ'],
    nouns: ['ការចូលប្រព័ន្ធ', 'ទំព័របង់ប្រាក់', 'ការនាំចេញ CSV', 'របៀបងងឹត', 'ការផ្ទុករូបភាព', 'ការជ្រើសរើសកាលបរិច្ឆេទ'],
    title: joined,
    remarks: [
      'អាចបង្កើតឡើងវិញនៅលើ main',
      'មើលទៅល្អ',
      'ខូចតាំងពីកំណែមុន',
      'ត្រូវការតេស្តមុនបញ្ចូល',
      'បានកែរួចហើយ សូមពិនិត្យម្តងទៀត',
      'អតិថិជនសួររឿងនេះជាញឹកញាប់',
    ],
  },
];

/** A task's language, from its id alone, so its comments are written in it too. */
const localeOf = (taskId: number): Locale => (taskId % 2 ? ENGLISH : OTHERS[(taskId >> 1) % OTHERS.length]);

/** Seedable, so the node benchmark measures the same rows on every run. */
export type Random = () => number;
export const createRandom = (seed: number): Random => {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
};

export class Generator {
  private commentSeq = 1;
  private lastTs = 0;

  constructor(private readonly random: Random = Math.random) {}

  rand(n: number) {
    return Math.floor(this.random() * n);
  }

  pick<T>(items: readonly T[]): T {
    return items[this.rand(items.length)];
  }

  chance(p: number) {
    return this.random() < p;
  }

  /** Strictly increasing, so two events in the same millisecond still order deterministically. */
  nextTimestamp() {
    this.lastTs = Math.max(this.lastTs + 1, Date.now());
    return this.lastTs;
  }

  /** A comment on `taskId`, in the task's language. */
  remark(taskId: number) {
    return this.pick(localeOf(taskId).remarks);
  }

  title(id: number) {
    const locale = localeOf(id);
    return locale.title(this.pick(locale.verbs), this.pick(locale.nouns));
  }

  task(id: number, updatedAt: number): Task {
    return {
      id,
      project_id: PROJECT_ID,
      archived: false,
      updated_at: updatedAt,
      title: this.title(id),
      // Skewed like a real tracker: most tasks are open or done, few in review.
      status: this.pick([
        'open',
        'open',
        'open',
        'in_progress',
        'in_progress',
        'review',
        'done',
        'done',
        'done',
        'done',
      ]),
      priority: this.pick([0, 1, 1, 1, 2, 2, 3]),
      unread: this.chance(0.4),
      assignee_id: this.chance(0.7) ? this.pick(USERS).id : null,
      milestone_id: this.chance(0.75) ? this.pick(MILESTONES).id : null,
      label_ids: LABELS.filter(() => this.chance(0.15)).map((label) => label.id),
      watcher_ids: USERS.filter(() => this.chance(0.1)).map((user) => user.id),
      comment_count: 0,
      last_comment: this.remark(id),
    };
  }

  comment(taskId: number, createdAt: number, body = this.remark(taskId)): Comment {
    const id = this.commentSeq++;
    return {
      id,
      task_id: taskId,
      created_at: createdAt,
      author_id: this.pick(USERS).id,
      body,
    };
  }

  /** Comment ids keep counting past whatever a previous run left in a persistent database. */
  bumpCommentSeq(minNext: number) {
    this.commentSeq = Math.max(this.commentSeq, minNext);
  }
}
