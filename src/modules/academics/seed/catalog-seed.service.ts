import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { promises as fs } from 'fs';
import { Model } from 'mongoose';
import * as path from 'path';
import { AcademicDraftStatus } from '../academic.constants';
import { hasSyllabusDetails, syllabusTags } from '../academic.util';
import {
  canonicalDepartmentId,
  isCompulsoryCourseFolder,
  isSharedCoursePlaceholder,
} from '../academic.util';
import { Subject, SubjectDocument } from '../schemas/subject.schema';
import { STARTER_DEPARTMENTS } from './starter-catalog';
import { StructureService } from '../structure.service';
import { CoursesService } from '../courses.service';
import { SubjectsService } from '../subjects.service';
import { SeedLedgerService } from './seed-ledger.service';

@Injectable()
export class CatalogSeedService implements OnModuleInit {
  private readonly logger = new Logger(CatalogSeedService.name);

  constructor(
    private readonly structure: StructureService,
    private readonly subjects: SubjectsService,
    private readonly courses: CoursesService,
    @InjectModel(Subject.name)
    private readonly subjectModel: Model<SubjectDocument>,
    private readonly ledger: SeedLedgerService,
  ) {}

  /**
   * Runs on every start. The admin's data always wins: seed files only add
   * records the seed has never added before, and one-time fixes run once.
   * To change a record that already exists, edit it in the admin panel.
   */
  async onModuleInit() {
    try {
      const result = await this.syncAppCatalog();
      this.logger.log(
        `App catalog sync: +${result.subjects.created} subjects, ${result.subjects.skipped} already seeded, +${result.structure.colleges?.created ?? 0} colleges`,
      );
    } catch (err) {
      this.logError('App catalog sync failed', err);
    }
    try {
      const seeded = await this.seedCalculatorCourseLists();
      this.logger.log(
        `Calculator course lists: +${seeded.created} courses, ${seeded.skipped} already seeded`,
      );
    } catch (err) {
      this.logError('Calculator course list seed failed', err);
    }
    await this.runOneTimeFixes();
  }

  /**
   * Data fixes from earlier versions. Each runs once, the first time a build
   * that has it starts, and is recorded so it never runs again. Add a new fix
   * under a new name; never rename or reuse one.
   */
  private async runOneTimeFixes() {
    const fixes: Array<[string, () => Promise<unknown>]> = [
      ['2026-11-align-department-aliases', () => this.subjects.alignWithApp()],
      [
        '2026-11-purge-shared-course-placeholders',
        () => this.subjects.purgeSharedCoursePlaceholders(),
      ],
      [
        '2026-11-link-courses-to-subjects',
        () => this.courses.syncFromSubjects(),
      ],
      [
        '2026-11-strip-syllabus-copies',
        () => this.courses.stripSubjectSyllabusCopies(),
      ],
      [
        '2026-11-tag-courses-without-syllabus',
        () => this.markCoursesWithoutSyllabus(),
      ],
      [
        '2026-11-repair-object-object-lab-details',
        async () => this.courses.repairObjectText(await this.syllabusRows()),
      ],
    ];
    for (const [name, fix] of fixes) {
      try {
        const ran = await this.ledger.once(
          name,
          async () => (await fix()) ?? true,
        );
        if (ran !== undefined) this.logger.log(`One-time fix done: ${name}`);
      } catch (err) {
        this.logError(
          `One-time fix ${name} failed; it will retry on the next start`,
          err,
        );
      }
    }
  }

  private logError(what: string, err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    this.logger.error(`${what}: ${message}`);
  }

  private async syllabusRows(): Promise<unknown[]> {
    const root = await this.findSyllabusRoot();
    if (!root) return [];
    return (await this.collectJsonFiles(root)).flatMap((file): unknown[] =>
      Array.isArray(file.raw) ? (file.raw as unknown[]) : [],
    );
  }

  /**
   * Adds subjects, compulsory courses and starter structure from the syllabus
   * JSON that the seed has never added. Never changes or restores a record an
   * admin edited or deleted. Also run by the admin's "Sync app catalog".
   */
  async syncAppCatalog() {
    const structure = await this.structure.ensureStarter();
    const syllabusRoot = await this.findSyllabusRoot();
    if (!syllabusRoot) {
      this.logger.warn(
        'syllabus/ folder not found. Structure was seeded; subject JSON was skipped.',
      );
      return {
        structure,
        subjects: { created: 0, updated: 0, skipped: 0, failed: 0, files: 0 },
        syllabusRoot: null as string | null,
      };
    }

    const files = await this.collectJsonFiles(syllabusRoot);
    const subjectRows: Array<{
      folderName: string;
      departmentId: string | null;
      rows: unknown[];
    }> = [];
    const sharedRows: unknown[] = [];
    for (const file of files) {
      const rows: unknown[] = Array.isArray(file.raw)
        ? (file.raw as unknown[])
        : [];
      const departmentId = this.firstString(rows, 'departmentId');
      const sharedFolder =
        isCompulsoryCourseFolder(file.folderName) ||
        (departmentId != null &&
          isSharedCoursePlaceholder(canonicalDepartmentId(departmentId)));
      if (sharedFolder) sharedRows.push(...rows);
      else
        subjectRows.push({ folderName: file.folderName, departmentId, rows });
    }

    // Compulsory courses: only codes the seed has never added.
    const sharedCodes = sharedRows.map((row) => this.rowCode(row));
    const freshCodes = await this.ledger.unseen(
      'course',
      sharedCodes.filter((code): code is string => !!code),
      () => this.courses.allCodes(),
    );
    for (const row of sharedRows) {
      const code = this.rowCode(row);
      if (!code || !freshCodes.has(code)) continue;
      try {
        await this.subjects.importAsSharedCourse(
          row,
          AcademicDraftStatus.Ready,
        );
      } catch (err) {
        this.logError('Shared course skipped', err);
      }
    }
    await this.ledger.remember(
      'course',
      (await this.courses.allCodes()).filter((code) => freshCodes.has(code)),
    );

    // Department subjects: only slugs the seed has never added.
    const allSlugs = subjectRows.flatMap((file) =>
      file.rows
        .map((row) => this.rowSlug(row))
        .filter((slug): slug is string => !!slug),
    );
    const freshSlugs = await this.ledger.unseen('subject', allSlugs, () =>
      this.subjectSlugs(),
    );
    const missing: unknown[] = [];
    for (const file of subjectRows) {
      const fresh = file.rows.filter((row) => {
        const slug = this.rowSlug(row);
        return slug != null && freshSlugs.has(slug);
      });
      if (!fresh.length) continue;
      if (file.departmentId) {
        const canonical = canonicalDepartmentId(file.departmentId);
        const known = STARTER_DEPARTMENTS.find(
          (dept) => dept.slug === canonical,
        );
        await this.structure.ensureDepartment(
          canonical,
          known?.name ?? file.folderName,
        );
      }
      missing.push(...fresh);
    }

    const imported = missing.length
      ? await this.subjects.importJson(missing, {
          createMissingStructure: true,
          insertStatus: AcademicDraftStatus.Ready,
          insertOnly: true,
        })
      : {
          created: 0,
          updated: 0,
          failed: 0,
          departmentsCreated: [],
          yearsCreated: [],
          errors: [],
        };
    const present = new Set(await this.subjectSlugs());
    await this.ledger.remember(
      'subject',
      [...freshSlugs].filter((slug) => present.has(slug)),
    );

    return {
      structure,
      syllabusRoot,
      subjects: {
        created: imported.created,
        updated: 0,
        skipped: allSlugs.length - freshSlugs.size,
        failed: imported.failed,
        files: files.length,
        errors: imported.errors,
      },
    };
  }

  private async subjectSlugs(): Promise<string[]> {
    return (await this.subjectModel.distinct('slug').exec()).map((slug) =>
      String(slug),
    );
  }

  private rowCode(row: unknown): string | null {
    if (!row || typeof row !== 'object') return null;
    const code = (row as { code?: unknown }).code;
    if (typeof code !== 'string' && typeof code !== 'number') return null;
    return String(code).trim() || null;
  }

  /** Year 3 and 4 papers for the CGPA calculator. Adds only papers the seed has never added. */
  private async seedCalculatorCourseLists() {
    const rows = [
      ...(await this.readCourseList('3')),
      ...(await this.readCourseList('4')),
    ];
    const slugOf = (row: { departmentId: string; code: string }) =>
      `${row.departmentId}-${row.code}`;
    const fresh = await this.ledger.unseen('subject', rows.map(slugOf), () =>
      this.subjectSlugs(),
    );
    let created = 0;
    for (const row of rows) {
      const slug = slugOf(row);
      if (!fresh.has(slug)) continue;
      if (await this.subjectModel.exists({ slug }).exec()) continue;
      await this.structure.ensureDepartment(row.departmentId);
      await this.structure.ensureYear(row.yearId);
      const offering = {
        slug,
        departmentId: row.departmentId,
        yearId: row.yearId,
        code: row.code,
        title: row.title,
        titleBn: '',
        marks: row.marks,
        credits: row.credits,
        classHours: row.classHours,
        status: AcademicDraftStatus.Ready,
        tags: syllabusTags(false),
      };
      await this.subjectModel.create(offering);
      await this.courses.upsertFromSubject(offering, { insertOnly: true });
      created += 1;
    }
    await this.ledger.remember('subject', [...fresh]);
    return { created, skipped: rows.length - fresh.size };
  }

  /** Old means the course has no syllabus details, whatever year it belongs to. */
  private async markCoursesWithoutSyllabus() {
    const rows = await this.subjectModel
      .find()
      .select({
        _id: 1,
        code: 1,
        tags: 1,
        introduction: 1,
        description: 1,
        labDetails: 1,
        objectives: 1,
        outcomes: 1,
        prescribedTexts: 1,
        outline: 1,
        books: 1,
      })
      .lean()
      .exec();
    for (const row of rows) {
      const tags = syllabusTags(hasSyllabusDetails(row), row.tags ?? []);
      const current = [...(row.tags ?? [])].sort().join(',');
      const next = [...tags].sort().join(',');
      if (current !== next) {
        await this.subjectModel
          .updateOne({ _id: row._id }, { $set: { tags } })
          .exec();
      }
    }
  }

  private async readCourseList(yearId: string) {
    const name = `year${yearId}.json`;
    const candidates = [
      path.resolve(__dirname, 'course-lists', name),
      path.resolve(
        process.cwd(),
        'src/modules/academics/seed/course-lists',
        name,
      ),
      path.resolve(
        process.cwd(),
        'dist/src/modules/academics/seed/course-lists',
        name,
      ),
      // nest build copies assets to dist/modules, next to dist/src.
      path.resolve(
        __dirname,
        '../../../../modules/academics/seed/course-lists',
        name,
      ),
    ];
    for (const candidate of candidates) {
      try {
        const text = await fs.readFile(candidate, 'utf8');
        const parsed = JSON.parse(text) as Array<{
          departmentId: string;
          yearId: string;
          code: string;
          title: string;
          marks: number;
          credits: number;
          classHours: number;
        }>;
        if (!Array.isArray(parsed)) continue;
        return parsed;
      } catch {
        /* try next */
      }
    }
    this.logger.warn(`Course list not found: ${name}`);
    return [];
  }

  private async findSyllabusRoot(): Promise<string | null> {
    const candidates = [
      path.resolve(process.cwd(), '../syllabus'),
      path.resolve(process.cwd(), 'syllabus'),
      path.resolve(__dirname, '../../../../../syllabus'),
      path.resolve(__dirname, '../../../../syllabus'),
      // Copy bundled with the API (scripts/sync-syllabus.mjs), used where
      // only the api/ folder is deployed.
      path.resolve(__dirname, 'syllabus'),
      path.resolve(process.cwd(), 'src/modules/academics/seed/syllabus'),
      path.resolve(process.cwd(), 'dist/src/modules/academics/seed/syllabus'),
      path.resolve(__dirname, '../../../../modules/academics/seed/syllabus'),
    ];
    for (const dir of candidates) {
      try {
        await fs.access(path.join(dir, '1st-year'));
        return dir;
      } catch {
        /* try next */
      }
    }
    return null;
  }

  private async collectJsonFiles(root: string) {
    const out: { folderName: string; raw: unknown }[] = [];
    const years = await fs.readdir(root, { withFileTypes: true });
    for (const year of years) {
      if (!year.isDirectory()) continue;
      const subjects = await fs.readdir(path.join(root, year.name), {
        withFileTypes: true,
      });
      for (const subject of subjects) {
        if (!subject.isDirectory()) continue;
        const dir = path.join(root, year.name, subject.name);
        const names = await fs.readdir(dir);
        for (const jsonName of names
          .filter((name) => name.endsWith('.json'))
          .sort()) {
          const text = await fs.readFile(path.join(dir, jsonName), 'utf8');
          out.push({
            folderName: subject.name,
            raw: JSON.parse(text) as unknown,
          });
        }
      }
    }
    return out;
  }

  private firstString(rows: unknown[], key: string): string | null {
    const first = rows.find((row) => row && typeof row === 'object');
    if (!first || typeof first !== 'object') return null;
    const value = (first as Record<string, unknown>)[key];
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  }

  private rowSlug(row: unknown): string | null {
    if (!row || typeof row !== 'object') return null;
    const value =
      (row as { id?: unknown; slug?: unknown }).id ??
      (row as { slug?: unknown }).slug;
    return typeof value === 'string' && value.trim()
      ? value.trim().toLowerCase()
      : null;
  }
}
