import { defineCollection, t } from '@sqlive/core';
import type {
  Collection,
  DocOf,
  IndexDef,
  OnDelete,
  OnDeleteOptions,
  Populated,
  RelatedDocs,
  SearchField,
} from '@sqlive/core';

/**
 * The bench dataset: an issue tracker with several projects. A project is a workspace of its own:
 * its members, labels, milestones and tasks. Projects, users, labels and milestones are collections
 * of their own; a task holds their ids only and reads them through relations (`populate`), so a
 * renamed label shows on every task that has it without a write to those tasks.
 *
 * Tasks are listed by latest activity and filtered every way a real list is: an equality on an
 * indexed column, an IN over several values, a nullable reference, and arrays of ids. A new
 * comment moves its task to the top of the list.
 */
export const DEFAULT_PROJECT_ID = 1;

export const STATUSES = ['open', 'in_progress', 'review', 'done'] as const;
export type Status = (typeof STATUSES)[number];
export const PRIORITIES = [0, 1, 2, 3] as const;
export const PRIORITY_NAMES = ['low', 'normal', 'high', 'urgent'];

/** Free-text tags of a task, in several languages (`khach hang` finds "khách hàng"). */
export const TAGS = [
  'regression',
  'hotfix',
  'tech-debt',
  'needs review',
  'customer report',
  'good first issue',
  'khách hàng',
  'ưu tiên cao',
  'à vérifier',
  'dringend',
  '紧急',
  'お客様',
];

export const COLORS = ['#ef4444', '#f59e0b', '#10b981', '#3b82f6', '#8b5cf6', '#ec4899', '#14b8a6', '#64748b'];

/**
 * The tasks of project `p` have the ids `(p - 1) * TASK_ID_SPAN + 1` onwards, dense: the simulator
 * finds how many a project has by reading one row by rowid, and picks tasks of the project open in
 * the app without asking the database.
 */
export const TASK_ID_SPAN = 10_000_000;
export const taskIdOf = (projectId: number, n: number) => (projectId - 1) * TASK_ID_SPAN + n;
export const projectOfTask = (taskId: number) => Math.floor((taskId - 1) / TASK_ID_SPAN) + 1;

type ProjectSeed = {
  id: number;
  name: string;
  color: string;
  /** Its part of the seeded tasks. */
  share: number;
  /** User ids. The first user ("me") is a member of every project. */
  members: number[];
  labels: string[];
  milestones: string[];
};

/** What a fresh database starts with. Names can change afterwards: the database has the current ones. */
export const PROJECT_SEEDS: ProjectSeed[] = [
  {
    id: 1,
    name: 'Atlas',
    color: '#3b82f6',
    share: 0.55,
    members: [1, 2, 3, 4, 5, 6],
    labels: ['bug', 'feature', 'docs', 'perf', 'security', 'ux', 'infra', 'wontfix'],
    milestones: ['v1.0', 'v1.1', 'v2.0', 'backlog'],
  },
  {
    id: 2,
    name: 'Beacon',
    color: '#10b981',
    share: 0.25,
    members: [1, 7, 8, 9, 3],
    labels: ['bug', 'feature', 'design', 'mobile', 'api'],
    milestones: ['Sprint 1', 'Sprint 2', 'Sprint 3'],
  },
  {
    id: 3,
    name: 'Comet',
    color: '#f59e0b',
    share: 0.15,
    members: [1, 10, 11, 12, 2, 4, 5],
    labels: ['bug', 'feature', 'docs', 'billing', 'i18n', 'analytics', 'onboarding', 'support', 'legal', 'ops'],
    milestones: ['Q1', 'Q2', 'Q3', 'Q4', 'someday'],
  },
  {
    id: 4,
    name: 'Delta',
    color: '#ef4444',
    share: 0.05,
    members: [1, 6, 12],
    labels: ['bug', 'idea', 'blocked'],
    milestones: ['MVP'],
  },
];

export const USER_NAMES = [
  'Ada',
  'Linus',
  'Grace',
  'Ken',
  'Barbara',
  'Dennis',
  'Margaret',
  'Alan',
  'Edsger',
  'Frances',
  'Donald',
  'Radia',
];

/** "Me" for the `mine` filter and for the comments shown as sent. */
export const ME = 1;

/** Labels and milestones are numbered within their project: project 2's first label is 201. */
const localId = (projectId: number, index: number) => projectId * 100 + index + 1;

/** The ids of a project's members, labels and milestones, as seeded. Filters and presets pick from them. */
export type ProjectCatalog = { projectId: number; members: number[]; labels: number[]; milestones: number[] };

const seedOf = (projectId: number) => PROJECT_SEEDS.find((p) => p.id === projectId) ?? PROJECT_SEEDS[0];

export const catalogOf = (projectId: number): ProjectCatalog => {
  const seed = seedOf(projectId);
  return {
    projectId: seed.id,
    members: seed.members,
    labels: seed.labels.map((_, i) => localId(seed.id, i)),
    milestones: seed.milestones.map((_, i) => localId(seed.id, i)),
  };
};

const CATALOGS = new Map(PROJECT_SEEDS.map((seed) => [seed.id, catalogOf(seed.id)]));
const catalogOfTask = (taskId: number) => CATALOGS.get(projectOfTask(taskId)) ?? CATALOGS.get(DEFAULT_PROJECT_ID)!;

/** A label's name as seeded, for the simulator's renames. */
export const seededLabelName = (labelId: number) =>
  seedOf(Math.floor(labelId / 100)).labels[(labelId % 100) - 1] ?? `label ${labelId}`;
/**
 * The highest id the seed gives each collection. The generated tasks and comments refer to seeded
 * records only, so a record added later takes an id above these and can never be taken for one that
 * was deleted while a task or comment still holds its id.
 */
export const SEEDED_MAX_ID = {
  projects: Math.max(...PROJECT_SEEDS.map((p) => p.id)),
  users: USER_NAMES.length,
  labels: Math.max(...PROJECT_SEEDS.map((p) => localId(p.id, p.labels.length - 1))),
  milestones: Math.max(...PROJECT_SEEDS.map((p) => localId(p.id, p.milestones.length - 1))),
};

export const seededUserName = (userId: number) => USER_NAMES[userId - 1] ?? `user ${userId}`;

/** Everything but tasks and comments, for a fresh database. */
export const seedCatalog = () => ({
  projects: PROJECT_SEEDS.map(({ id, name, color }): Project => ({ id, name, color })),
  users: USER_NAMES.map((name, i): User => ({
    id: i + 1,
    name,
    project_ids: PROJECT_SEEDS.filter((p) => p.members.includes(i + 1)).map((p) => p.id),
  })),
  labels: PROJECT_SEEDS.flatMap((p) =>
    p.labels.map((name, i): Label => ({
      id: localId(p.id, i),
      project_id: p.id,
      name,
      color: COLORS[i % COLORS.length],
      archived: false,
    }))
  ),
  milestones: PROJECT_SEEDS.flatMap((p) =>
    p.milestones.map((name, i): Milestone => ({ id: localId(p.id, i), project_id: p.id, name }))
  ),
});

/** Few and small: held in memory (`cache: 'memory'`), so populating them reads nothing. */
export const projectSchema = defineCollection({
  fields: { id: t.int(), name: t.string(), color: t.string() },
  primaryKey: 'id',
  cache: 'memory',
});
export type Project = DocOf<typeof projectSchema>;

export const userSchema = defineCollection({
  fields: { id: t.int(), name: t.string(), project_ids: t.array(t.int()) },
  primaryKey: 'id',
  indexes: [{ path: 'project_ids', multi: true }],
  cache: 'memory',
  // Removing a project takes it out of its members' lists.
  relations: { projects: { from: 'projects', by: 'project_ids', many: true, onDelete: 'setNull' } },
});
export type User = DocOf<typeof userSchema>;

export const labelSchema = defineCollection({
  fields: { id: t.int(), project_id: t.int(), name: t.string(), color: t.string(), archived: t.boolean() },
  primaryKey: 'id',
  indexes: [['project_id']],
  cache: 'memory',
  relations: { project: { from: 'projects', by: 'project_id', onDelete: 'cascade' } },
});
export type Label = DocOf<typeof labelSchema>;

/**
 * Not in memory, unlike the others: a live task list keeps the milestones its rows refer to and
 * reads only the ones it has not seen.
 */
export const milestoneSchema = defineCollection({
  fields: { id: t.int(), project_id: t.int(), name: t.string() },
  primaryKey: 'id',
  indexes: [['project_id']],
  relations: { project: { from: 'projects', by: 'project_id', onDelete: 'cascade' } },
});
export type Milestone = DocOf<typeof milestoneSchema>;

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
    // For `onDelete`: a removed user or milestone is taken off its tasks through these.
    ['assignee_id'],
    ['milestone_id'],
  ],
};
export type IndexSet = keyof typeof TASK_INDEXES;

/**
 * Full-text search fields. The title is short, so it also gets a substring index (`nboard` finds
 * "onboarding"); the comment text is matched by words only. `tags` (free text) and `phones` are
 * arrays: a tag is found by its words or a piece of it, a phone by its digits whatever the
 * spaces, dots or dashes (`4155550123` finds "(415) 555-0123", `0123` too). Off with `{ search: false }`, to see
 * what keeping the FTS indexes costs each write.
 */
export const TASK_SEARCH: Record<string, SearchField> = {
  title: { weight: 5, match: 'both' },
  last_comment: 1,
  // Arrays: each item is indexed on its own, so a match never runs from one tag or phone into the next.
  tags: { weight: 3, match: 'both' },
  phones: { digits: true },
};
/**
 * A comment is written by hand, so its body is cleaned before it is indexed: a link counts as its host
 * (`https://ci.example.com/builds/…?job=web` as `ci.example.com`), a stretched word as two letters
 * (`Sooooo` as `soo`, so `sooooooo` finds it too), and a word longer than 32 characters, a trace id
 * or a token, is left out of the dictionary.
 */
export const COMMENT_SEARCH: Record<string, SearchField> = { body: { cleanup: true } };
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
      /** Free text, unlike the labels: stored on the task, searched as an array. */
      tags: t.array(t.string()),
      /** The reporter's contact numbers, as typed: searched by their digits. */
      phones: t.array(t.string()),
    },
    primaryKey: 'id',
    indexes: TASK_INDEXES[indexes],
    ...(search ? { search: TASK_SEARCH } : {}),
    // Removing a project removes its tasks. Removing a user, a milestone or a label takes it off
    // the tasks: only with the `full` indexes, the ones that find them. A project or a label can
    // reach hundreds of thousands of tasks, so that runs after the removal, a chunk at a time
    // (`deferred`), and the lists keep moving meanwhile.
    relations: {
      project: { from: 'projects', by: 'project_id', onDelete: { action: 'cascade', deferred: true } },
      assignee: { from: 'users', by: 'assignee_id', onDelete: setNullWith(indexes) },
      watchers: { from: 'users', by: 'watcher_ids', many: true, onDelete: setNullWith(indexes) },
      milestone: { from: 'milestones', by: 'milestone_id', onDelete: setNullWith(indexes) },
      // An archived label is still in `label_ids` (filters keep working), but no longer shown.
      labels: {
        from: 'labels',
        by: 'label_ids',
        many: true,
        match: { archived: false },
        onDelete: setNullWith(indexes),
      },
    },
  });

const setNullWith = (indexes: IndexSet): OnDelete | OnDeleteOptions =>
  indexes === 'full' ? { action: 'setNull', deferred: true } : 'nothing';
export const taskSchema = taskSchemaWith('full');
export type Task = DocOf<typeof taskSchema>;

/** `project_id` is the task's, kept on the comment so a search of comments stays within a project. */
export const commentSchemaWith = ({ search = true }: SchemaOptions = {}) =>
  defineCollection({
    fields: {
      id: t.int(),
      task_id: t.int(),
      project_id: t.int(),
      created_at: t.int(),
      author_id: t.int(),
      body: t.string(),
    },
    primaryKey: 'id',
    indexes: [['task_id', 'created_at']],
    ...(search ? { search: COMMENT_SEARCH } : {}),
    relations: {
      // Removing a task removes its comments. A removed author leaves the comment as it is.
      task: { from: 'tasks', by: 'task_id', onDelete: 'cascade' },
      author: { from: 'users', by: 'author_id' },
    },
  });
export const commentSchema = commentSchemaWith();
export type Comment = DocOf<typeof commentSchema>;

export const collectionsWith = (indexes: IndexSet, options: SchemaOptions = {}) => ({
  projects: projectSchema,
  users: userSchema,
  labels: labelSchema,
  milestones: milestoneSchema,
  tasks: taskSchemaWith(indexes, options),
  comments: commentSchemaWith(options),
});
export const collections = collectionsWith('full');
export type Collections = typeof collections;

export type TaskRelations = RelatedDocs<Collections, Collections['tasks']>;
export type CommentRelations = RelatedDocs<Collections, Collections['comments']>;
export type TaskCollection = Collection<Task, TaskRelations>;
export type CommentCollection = Collection<Comment, CommentRelations>;

/** What a task row shows besides the task itself. */
export const TASK_POPULATE = ['assignee', 'milestone', 'labels'] as const;
export type TaskRow = Populated<Task, TaskRelations, (typeof TASK_POPULATE)[number]>;
export const COMMENT_POPULATE = ['author'] as const;
export type CommentRow = Populated<Comment, CommentRelations, (typeof COMMENT_POPULATE)[number]>;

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
    'CI failed again: https://ci.example.com/builds/8f3a9c2e?job=web',
    'Sooooo much faster now, thanks!',
    'Trace id 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08 in the logs.',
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

  /** Task `id` of the project its id belongs to, with members, labels and milestones of that project. */
  task(id: number, updatedAt: number): Task {
    const catalog = catalogOfTask(id);
    return {
      id,
      project_id: catalog.projectId,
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
      assignee_id: this.chance(0.7) ? this.pick(catalog.members) : null,
      milestone_id: this.chance(0.75) ? this.pick(catalog.milestones) : null,
      label_ids: catalog.labels.filter(() => this.chance(0.15)),
      watcher_ids: catalog.members.filter(() => this.chance(0.1)),
      comment_count: 0,
      last_comment: this.remark(id),
      tags: TAGS.filter(() => this.chance(0.12)),
      phones: this.chance(0.3) ? Array.from({ length: 1 + this.rand(2) }, () => this.phone()) : [],
    };
  }

  /** A contact number written the way people do: with spaces, dots, dashes or a country code. */
  phone() {
    const digits = (n: number) => Array.from({ length: n }, () => this.rand(10)).join('');
    return this.pick([
      () => `(${digits(3)}) ${digits(3)}-${digits(4)}`,
      () => `+84 9${digits(2)} ${digits(3)} ${digits(3)}`,
      () => `09${digits(2)}.${digits(3)}.${digits(3)}`,
      () => `+33 6 ${digits(2)} ${digits(2)} ${digits(2)} ${digits(2)}`,
      () => `0${digits(3)}-${digits(6)}`,
    ])();
  }

  comment(taskId: number, createdAt: number, body = this.remark(taskId)): Comment {
    const id = this.commentSeq++;
    const catalog = catalogOfTask(taskId);
    return {
      id,
      task_id: taskId,
      project_id: catalog.projectId,
      created_at: createdAt,
      author_id: this.pick(catalog.members),
      body,
    };
  }

  /** Comment ids keep counting past whatever a previous run left in a persistent database. */
  bumpCommentSeq(minNext: number) {
    this.commentSeq = Math.max(this.commentSeq, minNext);
  }
}
