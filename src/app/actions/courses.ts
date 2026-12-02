"use server";

import crypto from "crypto";
import { sql } from "@/lib/db";
import { createNotification } from "./notifications";
import { deleteAsset } from "@/lib/cloudinary";
import { awardPoints } from "@/lib/gamification";
import { getAuthSession, requireAdminSession, requireInstructorSession, requireUserSession } from "./auth";
import { requireCourseEditor } from "@/lib/course-authorization";
import { sanitizePlainText, sanitizeRichText } from "@/lib/content-security";
import { evaluateModuleAccess, type ModuleAccessMode } from "@/lib/module-access";
import { issueCourseCertificate } from "@/lib/course-certificates";
import { syncLearningPathCompletions } from "@/lib/learning-paths";
import { revalidatePath } from "next/cache";
import { z } from "zod";

const evaluationCriterionSchema = z.object({
    id: z.number().int().min(1),
    criterion: z.string().trim().min(1).max(200),
    question: z.string().trim().min(1).max(1000),
    options: z.array(z.object({
        key: z.enum(["A", "B", "C", "D"]),
        text: z.string().trim().min(1).max(200),
        score: z.number().int().min(1).max(4),
    })).min(2).max(4),
});

const evaluationConfigSchema = z.object({
    narasumber: z.array(evaluationCriterionSchema).max(30).optional(),
    organizer: z.array(evaluationCriterionSchema).max(30).optional(),
    skm: z.array(evaluationCriterionSchema).max(30).optional(),
}).nullable().optional();

let ensuredEvaluationConfigCol = false;
async function ensureEvaluationConfigColumn() {
    if (ensuredEvaluationConfigCol) return;
    await sql`ALTER TABLE courses ADD COLUMN IF NOT EXISTS evaluation_config JSONB`;
    await sql`ALTER TABLE courses ADD COLUMN IF NOT EXISTS organizer_name TEXT`;
    await sql`ALTER TABLE courses ADD COLUMN IF NOT EXISTS delivery_mode TEXT NOT NULL DEFAULT 'daring'`;
    await sql`ALTER TABLE courses ADD COLUMN IF NOT EXISTS location_name TEXT`;
    await sql`ALTER TABLE courses ADD COLUMN IF NOT EXISTS access_mode TEXT NOT NULL DEFAULT 'open'`;
    await sql`ALTER TABLE courses ADD COLUMN IF NOT EXISTS passcode TEXT`;
    ensuredEvaluationConfigCol = true;
}

let ensuredModuleAccessCols = false;
export async function ensureModuleAccessColumns() {
    if (ensuredModuleAccessCols) return;
    await sql`ALTER TABLE modules ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT true`;
    await sql`ALTER TABLE modules ADD COLUMN IF NOT EXISTS access_mode TEXT NOT NULL DEFAULT 'manual'`;
    await sql`ALTER TABLE modules ADD COLUMN IF NOT EXISTS active_from TIMESTAMPTZ`;
    await sql`ALTER TABLE modules ADD COLUMN IF NOT EXISTS active_until TIMESTAMPTZ`;
    ensuredModuleAccessCols = true;
}

const courseMutationSchema = z.object({
    title: z.string().trim().min(5).max(200),
    description: z.string().max(10_000).default(""),
    category: z.string().trim().min(2).max(100),
    level: z.enum(["Beginner", "Intermediate", "Advanced"]).default("Beginner"),
    thumbnailUrl: z.union([z.string().url().max(2048), z.literal("")]).default(""),
    status: z.enum(["draft", "active", "archived"]).default("draft"),
    pacingType: z.enum(["self_paced", "instructor_paced"]).default("self_paced"),
    instructorId: z.string().regex(/^[A-Za-z0-9_-]{1,255}$/).optional(),
    startDate: z.union([z.string().date(), z.literal("")]).optional(),
    endDate: z.union([z.string().date(), z.literal("")]).optional(),
    jp: z.number().int().min(0).max(10_000).default(0),
    certificateType: z.enum(["sertifikat", "surat_keterangan", "sttp"]).default("sertifikat"),
    certificateEnabled: z.boolean().default(true),
    certificateAutoIssue: z.boolean().default(true),
    certificateNumberPrefix: z.string().trim().toUpperCase().regex(/^[A-Z0-9-]{2,20}$/).default("CRS"),
    certificateStartNumber: z.number().int().min(1).nullable().optional(),
    passingScore: z.number().int().min(0).max(100).default(60),
    trainingType: z.enum(["elearning", "classical_facilitation"]).default("elearning"),
    targetOpd: z.string().trim().max(255).nullable().optional(),
    attendanceThreshold: z.number().int().min(1).max(100).default(80),
    documentationUrl: z.union([
        z.string().trim().url().max(2048).refine((u) => /^https?:\/\//i.test(u), "URL harus diawali http:// atau https://"),
        z.literal(""),
        z.null(),
    ]).optional(),
    organizerName: z.string().trim().max(500).nullable().optional(),
    deliveryMode: z.enum(["daring", "luring", "blended"]).default("daring"),
    locationName: z.string().trim().max(255).nullable().optional(),
    accessMode: z.enum(["open", "passcode", "approval"]).default("open"),
    passcode: z.string().trim().max(100).nullable().optional(),
    evaluationConfig: evaluationConfigSchema,
}).superRefine((course, context) => {
    if (course.pacingType === "instructor_paced" && !course.startDate) {
        context.addIssue({ code: "custom", path: ["startDate"], message: "Tanggal mulai wajib untuk instructor-paced." });
    }
    if (course.startDate && course.endDate && course.endDate < course.startDate) {
        context.addIssue({ code: "custom", path: ["endDate"], message: "Tanggal selesai harus setelah tanggal mulai." });
    }
    if ((course.deliveryMode === "luring" || course.deliveryMode === "blended") && !course.locationName?.trim()) {
        context.addIssue({ code: "custom", path: ["locationName"], message: "Nama tempat wajib diisi untuk pola klasikal/luring atau blended learning." });
    }
    if (course.accessMode === "passcode" && (!course.passcode || !course.passcode.trim())) {
        context.addIssue({ code: "custom", path: ["passcode"], message: "Kunci pendaftaran wajib diisi jika mode akses menggunakan kunci." });
    }
});

const templateUrlSchema = z.union([
    z.string().url().max(2048),
    z.string().regex(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/).max(2_800_000),
    z.literal("{{foto}}"),
    z.literal(""),
    z.null(),
]);
const certificateElementSchema = z.object({
    id: z.string().min(1).max(100),
    type: z.enum(["text", "image"]).optional().default("text"),
    text: z.string().max(5000).optional().default(""),
    imageUrl: templateUrlSchema.optional(),
    x: z.number().min(0).max(100),
    y: z.number().min(0).max(100),
    fontSize: z.number().min(6).max(200).optional().default(12),
    fontFamily: z.string().max(100).optional().default("bookman"),
    fontWeight: z.string().max(50).optional().default("normal"),
    color: z.string().regex(/^#[0-9A-Fa-f]{6}$/).optional().default("#000000"),
    textAlign: z.enum(["left", "center", "right", "justify"]).optional().default("center"),
    width: z.number().min(1).max(100),
    height: z.number().min(1).max(100).optional(),
});
const certificateTypeConfigSchema: z.ZodTypeAny = z.object({
    templateUrl: templateUrlSchema.optional(),
    orientation: z.enum(["landscape", "portrait"]).optional().default("landscape"),
    elements: z.array(certificateElementSchema).max(100).default([]),
    page2: z.object({
        enabled: z.boolean().default(false),
        templateUrl: templateUrlSchema.optional(),
        elements: z.array(certificateElementSchema).max(100).default([]),
    }).optional(),
});
const certificateSettingsSchema = z.object({
    sertifikat: certificateTypeConfigSchema.optional(),
    surat_keterangan: certificateTypeConfigSchema.optional(),
    sttp: certificateTypeConfigSchema.optional(),
}).passthrough();

interface CourseRecord {
    id: string;
    title: string;
    description: string;
    category: string;
    level: string;
    thumbnailUrl: string | null;
    status: "draft" | "active" | "archived";
    instructorId: string;
    instructorName?: string | null;
    jp: number;
    certificateType: string;
    certificateEnabled: boolean;
    certificateAutoIssue: boolean;
    certificateNumberPrefix: string;
    passingScore: number;
    pacingType?: "self_paced" | "instructor_paced";
    startDate: string | null;
    endDate: string | null;
    trainingType?: "elearning" | "classical_facilitation";
    targetOpd?: string | null;
    attendanceThreshold?: number;
    documentationUrl?: string | null;
    organizerName?: string | null;
    deliveryMode?: "daring" | "luring" | "blended";
    locationName?: string | null;
    accessMode?: "open" | "passcode" | "approval";
    passcode?: string | null;
    evaluationConfig?: z.infer<typeof evaluationConfigSchema>;
    createdAt: string;
    updatedAt: string;
}

interface EnrollmentRecord {
    id: string;
    userId: string;
    courseId: string;
    status: string;
    progress: number;
    enrolledAt: string;
    completedAt: string | null;
    completedLessons: string[];
    title: string;
    category: string;
    description: string | null;
    thumbnailUrl: string | null;
    statementAccepted?: boolean;
    statementAcceptedAt?: string | null;
    attendedJp?: number;
    attendancePercentage?: number;
    evalNarasumberCompleted?: boolean;
    evalOrganizerCompleted?: boolean;
    evalUnderstandingCompleted?: boolean;
    evalSkmCompleted?: boolean;
    allEvaluationsCompleted?: boolean;
    trainingType?: string;
    deliveryMode?: string;
    targetOpd?: string | null;
    attendanceThreshold?: number;
    certificateEnabled?: boolean;
    passingScore?: number;
}

interface CourseContentLesson {
    id: string;
    moduleId: string;
    title: string;
    content: string | null;
    videoUrl: string | null;
    type: string;
    order: string;
    jp?: number;
    hasAttendance?: boolean;
    attendanceQrCode?: string | null;
    narasumberName?: string | null;
    sessionDate?: string | null;
    questions?: Array<{
        id: string;
        questionText: string;
        explanation?: string;
        options: Array<{ optionText: string; isCorrect: boolean }>;
    }>;
}

interface CourseContentModule {
    id: string;
    courseId: string;
    title: string;
    order: string;
    isActive?: boolean;
    accessMode?: ModuleAccessMode;
    activeFrom?: string | null;
    activeUntil?: string | null;
    isLocked?: boolean;
    lockReason?: string | null;
    lessons: CourseContentLesson[];
}

interface CourseOutlineLesson {
    id: string;
    title: string;
    type: string;
    order: string;
}

interface CourseOutlineModule {
    id: string;
    title: string;
    order: string;
    lessons: CourseOutlineLesson[];
}

interface QuizAttemptRecord {
    id: string;
    score: number;
    passed: boolean;
    answers: unknown;
    createdAt: string;
}

async function requireCourseAccess(courseId: string) {
    const session = await requireUserSession();
    if (["admin", "instructor"].includes(session.user.role)) {
        if (session.user.role === "admin") return session;
        const course = await sql`SELECT instructor_id AS "instructorId" FROM courses WHERE id = ${courseId}`;
        if (String(course[0]?.instructorId || "") === session.user.id) return session;
    }
    const enrollment = await sql`
        SELECT id, status FROM enrollments
        WHERE course_id = ${courseId} AND user_id = ${session.user.id}
        LIMIT 1
    `;
    if (!enrollment[0]) throw new Error("Anda belum terdaftar pada kursus ini.");
    if (enrollment[0].status === "pending_approval") throw new Error("Pendaftaran Anda masih menunggu persetujuan admin.");
    if (enrollment[0].status === "rejected") throw new Error("Pendaftaran Anda ditolak oleh admin.");
    const schedule = await sql`SELECT pacing_type, start_date, status FROM courses WHERE id = ${courseId} LIMIT 1`;
    if (schedule[0]?.status !== "active" && schedule[0]?.pacing_type === "instructor_paced" && schedule[0].start_date) {
        const startDay = new Date(String(schedule[0].start_date));
        startDay.setHours(0, 0, 0, 0);
        if (startDay.getTime() > Date.now()) {
            throw new Error("Materi kursus akan terbuka pada tanggal mulai yang ditetapkan instruktur.");
        }
    }
    return session;
}

async function canViewCourse(courseId: string, status: unknown, instructorId: unknown) {
    if (String(status) === "active") return true;
    const auth = await getAuthSession();
    if (!auth) return false;
    if (auth.user.role === "admin" || (auth.user.role === "instructor" && String(instructorId || "") === auth.user.id)) return true;
    const enrollment = await sql`SELECT id FROM enrollments WHERE course_id = ${courseId} AND user_id = ${auth.user.id} LIMIT 1`;
    return Boolean(enrollment[0]);
}

function normalizeQuizOptions(questionId: string, value: unknown) {
    const source = Array.isArray(value) ? value : [];
    return source.slice(0, 20).map((option, index) => {
        if (typeof option === "string") {
            return { id: String(index), questionId, optionText: option };
        }
        if (option && typeof option === "object") {
            const item = option as Record<string, unknown>;
            return {
                id: String(item.id ?? index),
                questionId,
                optionText: String(item.optionText ?? item.text ?? ""),
            };
        }
        return { id: String(index), questionId, optionText: "" };
    });
}

interface QuizAnswer {
    questionId: string;
    selectedOptionId: string;
}

function isQuizAnswer(value: unknown): value is QuizAnswer {
    if (!value || typeof value !== "object") return false;
    const answer = value as Record<string, unknown>;
    return typeof answer.questionId === "string" && answer.questionId.length <= 255
        && typeof answer.selectedOptionId === "string" && answer.selectedOptionId.length <= 255;
}

export async function getAllCourses() {
    try {
        await ensureEvaluationConfigColumn();
        const data = await sql`
            SELECT c.id, c.title, c.description, c.category, c.level, 
                   c.thumbnail_url as "thumbnailUrl", c.status, 
                   c.instructor_id as "instructorId",
                   u.name as "instructorName",
                   c.jp, 
                   c.certificate_type as "certificateType", c.certificate_enabled as "certificateEnabled",
                   c.certificate_auto_issue as "certificateAutoIssue", c.certificate_number_prefix as "certificateNumberPrefix",
                   c.certificate_start_number as "certificateStartNumber",
                   c.passing_score as "passingScore", c.pacing_type as "pacingType", TO_CHAR(c.start_date::date, 'YYYY-MM-DD') as "startDate", TO_CHAR(c.end_date::date, 'YYYY-MM-DD') as "endDate",
                   c.training_type as "trainingType", c.target_opd as "targetOpd", c.attendance_threshold as "attendanceThreshold",
                   c.documentation_url as "documentationUrl",
                   c.organizer_name as "organizerName",
                   COALESCE(c.delivery_mode, 'daring') as "deliveryMode",
                   c.location_name as "locationName",
                   COALESCE(c.access_mode, 'open') as "accessMode",
                   c.evaluation_config as "evaluationConfig",
                   c.created_at as "createdAt", 
                   c.updated_at as "updatedAt"
            FROM courses c
            LEFT JOIN users u ON u.id = c.instructor_id
            WHERE c.status = 'active'
            ORDER BY c.created_at DESC
        `;
        return data;
    } catch (err) {
        console.error("Failed to get all courses:", err);
        return [];
    }
}

export async function getCourseById(id: string): Promise<CourseRecord | null> {
    try {
        await ensureEvaluationConfigColumn();
        const data = await sql`
            SELECT c.id, c.title, c.description, c.category, c.level, 
                   c.thumbnail_url as "thumbnailUrl", c.status, 
                   c.instructor_id as "instructorId",
                   u.name as "instructorName",
                   c.jp, 
                   c.certificate_type as "certificateType", c.certificate_enabled as "certificateEnabled",
                   c.certificate_auto_issue as "certificateAutoIssue", c.certificate_number_prefix as "certificateNumberPrefix",
                   c.certificate_start_number as "certificateStartNumber",
                   c.passing_score as "passingScore", c.pacing_type as "pacingType", TO_CHAR(c.start_date::date, 'YYYY-MM-DD') as "startDate", TO_CHAR(c.end_date::date, 'YYYY-MM-DD') as "endDate",
                   c.training_type as "trainingType", c.target_opd as "targetOpd", c.attendance_threshold as "attendanceThreshold",
                   c.documentation_url as "documentationUrl",
                   c.organizer_name as "organizerName",
                   COALESCE(c.delivery_mode, 'daring') as "deliveryMode",
                   c.location_name as "locationName",
                   COALESCE(c.access_mode, 'open') as "accessMode",
                   c.passcode,
                   c.evaluation_config as "evaluationConfig",
                   c.created_at as "createdAt", 
                   c.updated_at as "updatedAt"
            FROM courses c
            LEFT JOIN users u ON u.id = c.instructor_id
            WHERE c.id = ${id}
        `;
        const course = data[0];
        if (!course || !(await canViewCourse(id, course.status, course.instructorId))) return null;
        
        // Hide passcode from non-instructors/non-admins
        const auth = await getAuthSession();
        const canSeePasscode = auth && (auth.user.role === "admin" || (auth.user.role === "instructor" && String(course.instructorId) === auth.user.id));
        if (!canSeePasscode) {
            delete (course as Record<string, unknown>).passcode;
        }

        return course as unknown as CourseRecord;
    } catch (err) {
        console.error(`Failed to get course ${id}:`, err);
        return null;
    }
}

export async function enrollInCourse(courseId: string, passcode?: string) {
    try {
        const session = await requireUserSession();
        const user = session.user;
        if (!/^[A-Za-z0-9_-]{1,255}$/.test(courseId)) return { success: false, error: "Kursus tidak valid." };

        const courseRes = await sql`
            SELECT id, title, category, jp, COALESCE(access_mode, 'open') as "accessMode", passcode
            FROM courses
            WHERE id = ${courseId} AND status = 'active'
              AND (end_date IS NULL OR end_date >= CURRENT_DATE)
        `;
        const course = courseRes[0];
        if (!course) return { success: false, error: "Kursus tidak tersedia untuk pendaftaran." };

        const accessMode = String(course.accessMode || "open");
        if (accessMode === "passcode") {
            const expected = String(course.passcode || "").trim();
            const provided = String(passcode || "").trim();
            if (!provided) {
                return { success: false, error: "Kunci pendaftaran wajib diisi.", requiresPasscode: true };
            }
            if (provided !== expected) {
                return { success: false, error: "Kunci pendaftaran salah. Silakan coba lagi.", requiresPasscode: true };
            }
        }

        const initialStatus = accessMode === "approval" ? "pending_approval" : "active";
        const id = `enroll_${crypto.randomUUID()}`;
        const now = new Date().toISOString();

        const inserted = await sql`
            INSERT INTO enrollments (id, user_id, course_id, title, category, progress, status, jp, enrolled_at)
            VALUES (${id}, ${user.id}, ${courseId}, ${course.title}, ${course.category}, 0, ${initialStatus}, ${course.jp || 0}, ${now})
            ON CONFLICT (user_id, course_id) DO UPDATE SET
                status = CASE 
                    WHEN enrollments.status = 'rejected' THEN ${initialStatus} 
                    ELSE enrollments.status 
                END
            RETURNING id, status
        `;
        if (!inserted[0]) return { success: false, error: "Anda sudah terdaftar di kursus ini." };

        if (initialStatus === "pending_approval") {
            await createNotification({
                userId: user.id,
                title: "Pendaftaran Menunggu Persetujuan",
                message: `Pengajuan pendaftaran kelas "${course.title}" telah diterima dan menunggu persetujuan admin.`,
                type: "info",
                link: `/courses/${courseId}`
            });
            return {
                success: true,
                status: "pending_approval",
                message: "Pendaftaran berhasil diajukan! Mohon menunggu persetujuan admin."
            };
        }

        // Send Notification for active enrollment
        await createNotification({
            userId: user.id,
            title: "Pendaftaran Sukses",
            message: `Anda telah berhasil terdaftar di kelas "${course.title}".`,
            type: "info",
            link: `/dashboard/courses/${courseId}`
        });

        return { success: true, status: "active" };
    } catch (err: unknown) {
        return { success: false, error: err instanceof Error ? err.message : "Gagal mendaftar kelas." };
    }
}

export async function checkEnrollment(courseId: string) {
    try {
        const session = await requireUserSession();
        const user = session.user;
        
        const data = await sql`
            SELECT id, status FROM enrollments 
            WHERE (course_id = ${courseId} OR id = ${courseId}) AND user_id = ${user.id}
            LIMIT 1
        `;
        if (!data[0]) return false;
        return data[0].status === "active" || data[0].status === "completed";
    } catch {
        return false;
    }
}

export async function getEnrollmentStatus(courseId: string): Promise<{
    enrolled: boolean;
    status: "active" | "completed" | "pending_approval" | "rejected" | null;
}> {
    try {
        const session = await requireUserSession();
        const user = session.user;

        const data = await sql`
            SELECT status FROM enrollments
            WHERE (course_id = ${courseId} OR id = ${courseId}) AND user_id = ${user.id}
            LIMIT 1
        `;
        if (!data[0]) return { enrolled: false, status: null };
        return {
            enrolled: true,
            status: data[0].status as "active" | "completed" | "pending_approval" | "rejected",
        };
    } catch {
        return { enrolled: false, status: null };
    }
}

export async function getEnrollment(courseId: string): Promise<EnrollmentRecord | null> {
    try {
        const session = await requireUserSession();
        const user = session.user;
        
        const data = await sql`
            SELECT enrollment.id, enrollment.user_id as "userId", enrollment.course_id as "courseId",
                   enrollment.status, enrollment.progress, enrollment.enrolled_at as "enrolledAt",
                   enrollment.completed_at as "completedAt", enrollment.completed_lessons as "completedLessons",
                   enrollment.statement_accepted as "statementAccepted",
                   enrollment.statement_accepted_at as "statementAcceptedAt",
                   enrollment.attended_jp as "attendedJp",
                   enrollment.attendance_percentage as "attendancePercentage",
                   enrollment.eval_narasumber_completed as "evalNarasumberCompleted",
                   enrollment.eval_organizer_completed as "evalOrganizerCompleted",
                   enrollment.eval_understanding_completed as "evalUnderstandingCompleted",
                   enrollment.eval_skm_completed as "evalSkmCompleted",
                   enrollment.all_evaluations_completed as "allEvaluationsCompleted",
                   COALESCE(course.title, enrollment.title) AS title,
                   COALESCE(course.category, enrollment.category) AS category,
                   course.description, course.thumbnail_url AS "thumbnailUrl",
                   course.training_type as "trainingType",
                   course.target_opd as "targetOpd",
                   course.attendance_threshold as "attendanceThreshold",
                   course.certificate_enabled as "certificateEnabled",
                   course.passing_score as "passingScore"
            FROM enrollments enrollment
            LEFT JOIN courses course ON course.id = enrollment.course_id
            WHERE (enrollment.course_id = ${courseId} OR enrollment.id = ${courseId})
            AND enrollment.user_id = ${user.id}
        `;
        return data[0] ? data[0] as unknown as EnrollmentRecord : null;
    } catch { return null; }
}

export async function updateLessonProgress(courseId: string, lessonId: string, completed: boolean) {
    try {
        const session = await requireUserSession();
        const user = session.user;

        if (!/^[A-Za-z0-9_-]{1,255}$/.test(courseId) || !/^[A-Za-z0-9_-]{1,255}$/.test(lessonId)) {
            return { success: false, error: "Data materi tidak valid." };
        }

        const enrRes = await sql`
            SELECT id, user_id as "userId", course_id as "courseId", 
                   status, progress, enrolled_at as "enrolledAt", 
                   completed_at as "completedAt", completed_lessons as "completedLessons", title
            FROM enrollments 
            WHERE (course_id = ${courseId} OR id = ${courseId}) 
            AND user_id = ${user.id}
            LIMIT 1
        `;
        
        const enrollment = enrRes[0];
        if (!enrollment) return { success: false, error: "Pendaftaran kursus tidak ditemukan." };

        const lessonRows = await sql`
            SELECT lesson.id, lesson.type
            FROM lessons lesson
            JOIN modules module ON module.id = lesson.module_id
            WHERE module.course_id = ${enrollment.courseId}
            ORDER BY module."order", lesson."order"
        `;
        const lesson = lessonRows.find((row) => String(row.id) === lessonId);
        if (!lesson) return { success: false, error: "Materi tidak termasuk dalam kursus ini." };

        if (completed && lesson.type === "quiz") {
            const passedAttempt = await sql`
                SELECT id FROM quiz_attempts
                WHERE user_id = ${user.id} AND lesson_id = ${lessonId} AND passed = TRUE
                LIMIT 1
            `;
            if (!passedAttempt[0]) {
                return { success: false, error: "Kuis harus lulus sebelum dapat ditandai selesai." };
            }
        }

        let completedLessons: string[] = [];
        if (enrollment.completedLessons) {
            try {
                const parsed = typeof enrollment.completedLessons === "string"
                    ? JSON.parse(enrollment.completedLessons)
                    : enrollment.completedLessons;
                completedLessons = Array.isArray(parsed) ? parsed.map(String) : [];
            } catch {
                completedLessons = [];
            }
        }

        const validLessonIds = new Set(lessonRows.map((row) => String(row.id)));
        completedLessons = [...new Set(completedLessons.filter((id) => validLessonIds.has(id)))];

        if (completed) {
            if (!completedLessons.includes(lessonId)) {
                completedLessons.push(lessonId);
            }
        } else {
            completedLessons = completedLessons.filter(id => id !== lessonId);
        }

        const totalLessons = lessonRows.length;
        const progressPercent = totalLessons > 0
            ? Math.min(100, Math.round((completedLessons.length / totalLessons) * 100))
            : 0;

        const isCompleted = totalLessons > 0 && completedLessons.length === totalLessons;
        const status = isCompleted ? "completed" : "active";
        const completedAt = isCompleted ? new Date().toISOString() : null;

        const updateRows = await sql`
            WITH previous AS (
                SELECT id, status FROM enrollments
                WHERE id = ${enrollment.id} AND user_id = ${user.id}
                FOR UPDATE
            ), updated AS (
                UPDATE enrollments target
                SET progress = ${progressPercent}, status = ${status},
                    completed_lessons = ${JSON.stringify(completedLessons)}, completed_at = ${completedAt}
                FROM previous
                WHERE target.id = previous.id
                RETURNING previous.status AS "previousStatus"
            )
            SELECT "previousStatus" FROM updated
        `;

        if (isCompleted && String(updateRows[0]?.previousStatus || "") !== "completed") {
            await awardPoints(user.id, 10);
            const issuedCertificate = await issueCourseCertificate(user.id, String(enrollment.courseId));
            await createNotification({
                userId: user.id,
                title: "Kelas Selesai! 🎉",
                message: issuedCertificate
                    ? `Selamat! Anda telah menyelesaikan kelas "${enrollment.title || 'Kursus'}". Sertifikat Anda sudah siap diunduh.`
                    : `Selamat! Anda telah menyelesaikan kelas "${enrollment.title || 'Kursus'}".`,
                type: "success",
                link: issuedCertificate ? "/dashboard/certificates" : `/dashboard/courses/${enrollment.id}/progress`,
            });
        }
        await syncLearningPathCompletions(user.id, String(enrollment.courseId));

        return { success: true, progress: progressPercent, status };
    } catch (err) {
        console.error("Failed to update progress:", err);
        return { success: false, error: "Gagal menyimpan progres materi." };
    }
}

export async function getUserEnrollments(): Promise<EnrollmentRecord[]> {
    try {
        const session = await requireUserSession();
        const user = session.user;
        
        const enrollments = await sql`
            SELECT e.id, e.user_id as "userId", e.course_id as "courseId", 
                   e.status, e.progress, e.enrolled_at as "enrolledAt", 
                   e.completed_at as "completedAt",
                   e.statement_accepted as "statementAccepted",
                   e.attended_jp as "attendedJp",
                   e.attendance_percentage as "attendancePercentage",
                   e.all_evaluations_completed as "allEvaluationsCompleted",
                   e.eval_narasumber_completed as "evalNarasumberCompleted",
                   e.eval_organizer_completed as "evalOrganizerCompleted",
                   e.eval_understanding_completed as "evalUnderstandingCompleted",
                   e.eval_skm_completed as "evalSkmCompleted",
                   COALESCE(c.title, e.title) AS title, COALESCE(c.category, e.category) AS category,
                   c.description, c.thumbnail_url as "thumbnailUrl",
                   c.training_type as "trainingType",
                   c.delivery_mode as "deliveryMode",
                   COALESCE(c.attendance_threshold, 80) as "attendanceThreshold",
                   COALESCE(c.certificate_enabled, true) as "certificateEnabled"
            FROM enrollments e
            LEFT JOIN courses c ON e.course_id = c.id
            WHERE e.user_id = ${user.id}
            ORDER BY e.enrolled_at DESC
        `;
        return enrollments as unknown as EnrollmentRecord[];
    } catch {
        return [];
    }
}

export async function getCourseOutline(courseId: string): Promise<CourseOutlineModule[]> {
    try {
        const courseRows = await sql`SELECT status, instructor_id AS "instructorId" FROM courses WHERE id = ${courseId} LIMIT 1`;
        if (!courseRows[0] || !(await canViewCourse(courseId, courseRows[0].status, courseRows[0].instructorId))) return [];
        const modules = await sql`
            SELECT id, title, "order" FROM modules
            WHERE course_id = ${courseId} ORDER BY "order" ASC
        `;
        return await Promise.all(modules.map(async (module) => ({
            id: String(module.id),
            title: String(module.title),
            order: String(module.order),
            lessons: (await sql`
                SELECT id, title, type, "order" FROM lessons
                WHERE module_id = ${module.id} ORDER BY "order" ASC
            `).map((lesson) => ({
                id: String(lesson.id), title: String(lesson.title),
                type: String(lesson.type), order: String(lesson.order),
            })),
        })));
    } catch {
        return [];
    }
}

export async function getCourseContent(
    courseId: string,
    options?: { includeLockedContent?: boolean }
): Promise<CourseContentModule[]> {
    try {
        await requireCourseAccess(courseId);
        await ensureModuleAccessColumns();
        const modules = await sql`
            SELECT id, title, "order",
                   COALESCE(is_active, true) AS "isActive",
                   COALESCE(access_mode, 'manual') AS "accessMode",
                   active_from AS "activeFrom",
                   active_until AS "activeUntil"
            FROM modules 
            WHERE course_id = ${courseId} 
            ORDER BY "order" ASC
        `;

        return await Promise.all(modules.map(async (mod) => {
            const accessMode: ModuleAccessMode = mod.accessMode === "scheduled" ? "scheduled" : "manual";
            const isActive = mod.isActive !== false;
            const activeFrom = mod.activeFrom ? new Date(String(mod.activeFrom)).toISOString() : null;
            const activeUntil = mod.activeUntil ? new Date(String(mod.activeUntil)).toISOString() : null;
            const access = evaluateModuleAccess({ isActive, accessMode, activeFrom, activeUntil });
            const isLocked = !access.accessible;
            const hideContent = isLocked && !options?.includeLockedContent;

            const lessons = await sql`
                SELECT id, title, type, video_url as "videoUrl", content, "order",
                       jp, has_attendance as "hasAttendance", attendance_qr_code as "attendanceQrCode",
                       narasumber_name as "narasumberName", session_date as "sessionDate"
                FROM lessons 
                WHERE module_id = ${mod.id} 
                ORDER BY "order" ASC
            `;
            const lessonIds = lessons.map((l) => String(l.id));
            const quizRows = !hideContent && lessonIds.length > 0
                ? await sql`
                    SELECT id, lesson_id AS "lessonId", question, options, correct_option_index AS "correctOptionIndex"
                    FROM quiz_questions
                    WHERE lesson_id = ANY(${lessonIds})
                    ORDER BY "order" ASC, id ASC
                  `
                : [];
            return {
                id: String(mod.id),
                courseId,
                title: String(mod.title),
                order: String(mod.order),
                isActive,
                accessMode,
                activeFrom,
                activeUntil,
                isLocked,
                lockReason: isLocked ? access.reason : null,
                lessons: lessons.map((lesson) => {
                    const lessonId = String(lesson.id);
                    const lessonQuestions = quizRows
                        .filter((qr) => String(qr.lessonId) === lessonId)
                        .map((qr) => {
                            let rawOptions: unknown[] = [];
                            if (Array.isArray(qr.options)) {
                                rawOptions = qr.options;
                            } else if (typeof qr.options === "string") {
                                try {
                                    const parsed = JSON.parse(qr.options);
                                    if (Array.isArray(parsed)) rawOptions = parsed;
                                } catch {
                                    rawOptions = [];
                                }
                            }
                            const correctIdx = Number(qr.correctOptionIndex ?? 0);
                            return {
                                id: String(qr.id),
                                questionText: String(qr.question || ""),
                                explanation: "",
                                options: rawOptions.map((opt, idx) => ({
                                    optionText: typeof opt === "string"
                                        ? opt
                                        : String((opt as Record<string, unknown>)?.optionText || ""),
                                    isCorrect: idx === correctIdx,
                                })),
                            };
                        });
                    return {
                        id: lessonId,
                        moduleId: String(mod.id),
                        title: String(lesson.title),
                        videoUrl: hideContent ? null : (lesson.videoUrl ? String(lesson.videoUrl) : null),
                        type: String(lesson.type),
                        order: String(lesson.order),
                        content: hideContent ? null : (lesson.content ? sanitizeRichText(String(lesson.content)) : null),
                        jp: Number(lesson.jp || 0),
                        hasAttendance: lesson.hasAttendance !== false,
                        attendanceQrCode: hideContent ? null : (lesson.attendanceQrCode ? String(lesson.attendanceQrCode) : null),
                        narasumberName: lesson.narasumberName ? String(lesson.narasumberName) : null,
                        sessionDate: lesson.sessionDate ? String(lesson.sessionDate) : null,
                        questions: lessonQuestions,
                    };
                })
            };
        }));
    } catch (err) {
        console.error("Failed to get course content:", err);
        return [];
    }
}

export async function getLessonData(lessonId: string) {
    try {
        const course = await sql`
            SELECT module.course_id AS "courseId"
            FROM lessons lesson JOIN modules module ON module.id = lesson.module_id
            WHERE lesson.id = ${lessonId}
        `;
        if (!course[0]) return null;
        await requireCourseAccess(String(course[0].courseId));
        const data = await sql`
            SELECT id, module_id AS "moduleId", title, content,
                   video_url AS "videoUrl", type, "order"
            FROM lessons WHERE id = ${lessonId}
        `;
        return data[0] || null;
    } catch {
        return null;
    }
}

export async function getQuizQuestions(lessonId: string) {
    try {
        const course = await sql`
            SELECT module.course_id AS "courseId"
            FROM lessons lesson JOIN modules module ON module.id = lesson.module_id
            WHERE lesson.id = ${lessonId}
        `;
        if (!course[0]) return [];
        await requireCourseAccess(String(course[0].courseId));
        const data = await sql`
            SELECT id, lesson_id AS "lessonId", question AS "questionText", options, "order"
            FROM quiz_questions WHERE lesson_id = ${lessonId} ORDER BY "order" ASC, id ASC
        `;
        return data.map((question) => ({
            id: String(question.id),
            lessonId: String(question.lessonId),
            questionText: String(question.questionText),
            order: String(question.order ?? 0),
            options: normalizeQuizOptions(String(question.id), question.options),
        }));
    } catch {
        return [];
    }
}

export async function submitQuizAttempt(lessonId: string, answers: unknown) {
    try {
        const session = await requireUserSession();
        const user = session.user;

        if (!Array.isArray(answers) || answers.length > 100 || answers.some((answer) => !isQuizAnswer(answer))) {
            return { success: false, error: "Jawaban kuis tidak valid." };
        }
        const validatedAnswers = answers as QuizAnswer[];
        const courseRows = await sql`
            SELECT module.course_id AS "courseId", course.passing_score AS "passingScore"
            FROM lessons lesson JOIN modules module ON module.id = lesson.module_id
            JOIN courses course ON course.id = module.course_id
            WHERE lesson.id = ${lessonId}
        `;
        if (!courseRows[0]) return { success: false, error: "Kuis tidak ditemukan." };
        await requireCourseAccess(String(courseRows[0].courseId));
        const recentAttempts = await sql`
            SELECT COUNT(*)::int AS count FROM quiz_attempts
            WHERE user_id = ${user.id} AND lesson_id = ${lessonId}
              AND created_at > CURRENT_TIMESTAMP - INTERVAL '1 minute'
        `;
        if (Number(recentAttempts[0]?.count || 0) >= 5) {
            return { success: false, error: "Terlalu banyak percobaan. Tunggu satu menit sebelum mencoba lagi." };
        }
        const rawQuestions = await sql`
            SELECT id, question AS "questionText", options,
                   correct_option_index AS "correctOptionIndex"
            FROM quiz_questions WHERE lesson_id = ${lessonId}
            ORDER BY "order" ASC, id ASC
        `;
        const questions = rawQuestions.map((question) => ({
            id: String(question.id),
            questionText: String(question.questionText),
            correctOptionIndex: Number(question.correctOptionIndex),
            options: normalizeQuizOptions(String(question.id), question.options),
        }));
        if (questions.length === 0) return { success: false, error: "Kuis tidak ditemukan." };

        let correctCount = 0;
        const review = questions.map((q) => {
            const answerObj = validatedAnswers.find((answer) => answer.questionId === q.id);
            
            const selectedOptionId = answerObj?.selectedOptionId || null;
            const isCorrect = selectedOptionId !== null && String(selectedOptionId) === String(q.correctOptionIndex);
            
            if (isCorrect) correctCount++;
            
            const selectedOpt = q.options.find((option) => option.id === selectedOptionId);
            const correctOpt = q.options.find((option) => option.id === String(q.correctOptionIndex));

            return {
                questionId: q.id,
                questionText: q.questionText,
                explanation: null,
                isCorrect,
                selectedOptionId,
                selectedOptionText: selectedOpt?.optionText || null,
                selectedOptionExplanation: null,
                correctOptionId: String(q.correctOptionIndex),
                correctOptionText: correctOpt?.optionText || null,
                options: q.options.map((option) => ({
                    ...option,
                    isCorrect: option.id === String(q.correctOptionIndex),
                    explanation: null
                }))
            };
        });

        const scorePercent = Math.round((correctCount / questions.length) * 100);
        const passingScore = Number(courseRows[0].passingScore ?? 60);
        const passed = scorePercent >= passingScore;
        const attemptId = `att_${crypto.randomUUID()}`;

        await sql`
            INSERT INTO quiz_attempts (id, user_id, lesson_id, score, passed, answers)
            VALUES (${attemptId}, ${user.id}, ${lessonId}, ${scorePercent}, ${passed}, ${JSON.stringify(validatedAnswers)})
        `;

        if (passed) {
            await updateLessonProgress(String(courseRows[0].courseId), lessonId, true);
        }

        return { 
            success: true, 
            attemptId, 
            score: scorePercent, 
            totalQuestions: questions.length, 
            passed, 
            passingScore,
            scorePercent,
            review 
        };
    } catch (err) {
        console.error("Quiz submission error:", err);
        return { success: false, error: "Gagal mengirim jawaban kuis." };
    }
}

export async function getQuizAttempt(lessonId: string): Promise<QuizAttemptRecord | null> {
    try {
        const session = await requireUserSession();
        const user = session.user;

        const data = await sql`
            SELECT id, score, passed, answers, created_at as "createdAt"
            FROM quiz_attempts
            WHERE user_id = ${user.id} AND lesson_id = ${lessonId}
            ORDER BY created_at DESC
            LIMIT 1
        `;
        return data[0] ? data[0] as unknown as QuizAttemptRecord : null;
    } catch { return null; }
}

export async function getCoursesWithStats(): Promise<Array<CourseRecord & { instructorName: string; studentCount: number; pendingCount: number }>> {
    try {
        const session = await requireInstructorSession();

        // Single JOIN query instead of 1 + 2N Neon HTTP round-trips
        const rows = session.user.role === "admin"
            ? await sql`
                SELECT c.id, c.title, c.description, c.category, c.level,
                       c.thumbnail_url as "thumbnailUrl", c.status,
                       c.instructor_id as "instructorId", c.jp,
                       c.certificate_type as "certificateType", c.certificate_enabled as "certificateEnabled",
                       c.certificate_auto_issue as "certificateAutoIssue", c.certificate_number_prefix as "certificateNumberPrefix",
                       c.certificate_start_number as "certificateStartNumber",
                       c.passing_score as "passingScore", c.pacing_type as "pacingType", c.start_date as "startDate", c.end_date as "endDate",
                       c.created_at as "createdAt", c.updated_at as "updatedAt",
                       COALESCE(c.access_mode, 'open') as "accessMode",
                       c.passcode,
                       COALESCE(u.name, 'Internal Team') as "instructorName",
                       COALESCE(e.student_count, 0)::int as "studentCount",
                       COALESCE(e.pending_count, 0)::int as "pendingCount"
                FROM courses c
                LEFT JOIN users u ON u.id = c.instructor_id
                LEFT JOIN (
                    SELECT course_id, 
                           COUNT(*) FILTER (WHERE status != 'pending_approval' AND status != 'rejected')::int AS student_count,
                           COUNT(*) FILTER (WHERE status = 'pending_approval')::int AS pending_count
                    FROM enrollments
                    GROUP BY course_id
                ) e ON e.course_id = c.id
                ORDER BY c.created_at DESC
              `
            : await sql`
                SELECT c.id, c.title, c.description, c.category, c.level,
                       c.thumbnail_url as "thumbnailUrl", c.status,
                       c.instructor_id as "instructorId", c.jp,
                       c.certificate_type as "certificateType", c.certificate_enabled as "certificateEnabled",
                       c.certificate_auto_issue as "certificateAutoIssue", c.certificate_number_prefix as "certificateNumberPrefix",
                       c.certificate_start_number as "certificateStartNumber",
                       c.passing_score as "passingScore", c.pacing_type as "pacingType", c.start_date as "startDate", c.end_date as "endDate",
                       c.created_at as "createdAt", c.updated_at as "updatedAt",
                       COALESCE(c.access_mode, 'open') as "accessMode",
                       c.passcode,
                       COALESCE(u.name, 'Internal Team') as "instructorName",
                       COALESCE(e.student_count, 0)::int as "studentCount",
                       COALESCE(e.pending_count, 0)::int as "pendingCount"
                FROM courses c
                LEFT JOIN users u ON u.id = c.instructor_id
                LEFT JOIN (
                    SELECT course_id, 
                           COUNT(*) FILTER (WHERE status != 'pending_approval' AND status != 'rejected')::int AS student_count,
                           COUNT(*) FILTER (WHERE status = 'pending_approval')::int AS pending_count
                    FROM enrollments
                    GROUP BY course_id
                ) e ON e.course_id = c.id
                WHERE c.instructor_id = ${session.user.id}
                   OR EXISTS (
                       SELECT 1 FROM course_staff_assignments csa
                       WHERE csa.course_id = c.id AND csa.user_id = ${session.user.id}
                   )
                ORDER BY c.created_at DESC
              `;

        return rows.map((row) => ({
            ...(row as unknown as CourseRecord),
            instructorName: String(row.instructorName || "Internal Team"),
            studentCount: Number(row.studentCount || 0),
            pendingCount: Number(row.pendingCount || 0),
        }));
    } catch (err) {
        console.error("Failed to get courses with stats:", err);
        return [];
    }
}

export async function deleteCourse(id: string) {
    try {
        await requireCourseEditor(id);

        // Find course thumbnail before deleting
        const course = await sql`SELECT thumbnail_url as "thumbnailUrl" FROM courses WHERE id = ${id}`;
        if (course[0]?.thumbnailUrl) {
            await deleteAsset(course[0].thumbnailUrl);
        }

        // Remove RESTRICT foreign-key dependents before deleting the course
        await sql`DELETE FROM learning_path_items WHERE course_id = ${id}`;
        await sql`DELETE FROM issued_course_certificates WHERE course_id = ${id}`;
        await sql`DELETE FROM courses WHERE id = ${id}`;
        return { success: true };
    } catch (err) {
        console.error("Failed to delete course:", err);
        return { success: false, error: "Gagal menghapus kursus." };
    }
}

export async function updateCourseStatus(id: string, status: string) {
    try {
        await requireCourseEditor(id);
        if (!["draft", "active", "archived"].includes(status)) {
            return { success: false, error: "Status kursus tidak valid." };
        }

        await sql`UPDATE courses SET status = ${status} WHERE id = ${id}`;
        return { success: true };
    } catch {
        return { success: false, error: "Gagal memperbarui status." };
    }
}

export async function createCourse(input: unknown) {
    try {
        const session = await requireInstructorSession();
        const parsed = courseMutationSchema.safeParse(input);
        if (!parsed.success) return { success: false, error: "Data kursus tidak valid." };
        const data = parsed.data;

        const id = `course_${crypto.randomUUID()}`;
        const now = new Date().toISOString();
        const instructorId = session.user.role === "admin" && data.instructorId
            ? String(data.instructorId)
            : session.user.id;

        // Jika user yang ditunjuk sebagai pengajar masih berstatus 'student', otomatis upgrade menjadi 'instructor'
        if (instructorId) {
            await sql`UPDATE users SET role = 'instructor' WHERE id = ${instructorId} AND role = 'student'`;
        }
        
        await ensureEvaluationConfigColumn();
        const evalConfigJson = data.evaluationConfig ? JSON.stringify(data.evaluationConfig) : null;

        await sql`
            INSERT INTO courses (
                id, title, description, category, level, thumbnail_url, status, instructor_id, pacing_type,
                start_date, end_date, jp, certificate_type, certificate_enabled, certificate_auto_issue,
                certificate_number_prefix, certificate_start_number, passing_score, training_type, target_opd,
                attendance_threshold, documentation_url, organizer_name, delivery_mode, location_name, access_mode, passcode, evaluation_config, created_at, updated_at
            ) VALUES (
                ${id}, ${sanitizePlainText(data.title)}, ${sanitizePlainText(data.description)}, ${data.category.replace(/&amp;/g, "&").trim()},
                ${data.level}, ${data.thumbnailUrl || null}, 'draft', ${instructorId}, ${data.pacingType}, ${data.startDate || null},
                ${data.endDate || null}, ${data.jp}, ${data.certificateType}, ${data.certificateEnabled},
                ${data.certificateEnabled && data.certificateAutoIssue}, ${data.certificateNumberPrefix},
                ${data.certificateStartNumber || null}, ${data.passingScore}, ${data.trainingType}, ${data.targetOpd || null},
                ${data.attendanceThreshold}, ${data.documentationUrl || null},
                ${data.organizerName ? sanitizePlainText(data.organizerName) : null},
                ${data.deliveryMode},
                ${data.deliveryMode === "daring" ? null : (data.locationName ? sanitizePlainText(data.locationName) : null)},
                ${data.accessMode},
                ${data.accessMode === "passcode" ? (data.passcode?.trim() || null) : null},
                ${evalConfigJson}::jsonb, ${now}, ${now}
            )
        `;
        
        return { success: true, courseId: id };
    } catch (err) {
        console.error("Failed to create course:", err);
        return { success: false, error: "Gagal membuat kursus." };
    }
}

export async function updateCourseDetails(id: string, input: unknown) {
    try {
        const session = await requireCourseEditor(id);
        const parsed = courseMutationSchema.safeParse(input);
        if (!parsed.success) return { success: false, error: "Data kursus tidak valid." };
        const data = parsed.data;

        await ensureEvaluationConfigColumn();
        const hasEvalConfig = data.evaluationConfig !== undefined;
        const evalConfigJson = data.evaluationConfig ? JSON.stringify(data.evaluationConfig) : null;

        const targetInstructorId = session.user.role === "admin" && data.instructorId ? String(data.instructorId) : session.user.id;
        if (targetInstructorId) {
            await sql`UPDATE users SET role = 'instructor' WHERE id = ${targetInstructorId} AND role = 'student'`;
        }

        const now = new Date().toISOString();
        await sql`
            UPDATE courses 
            SET title = ${sanitizePlainText(data.title)},
                description = ${sanitizePlainText(data.description)},
                category = ${data.category.replace(/&amp;/g, "&").trim()},
                level = ${data.level}, 
                thumbnail_url = ${data.thumbnailUrl || null},
                instructor_id = ${targetInstructorId},
                pacing_type = ${data.pacingType},
                start_date = ${data.startDate || null}, end_date = ${data.endDate || null}, jp = ${data.jp},
                certificate_type = ${data.certificateType}, certificate_enabled = ${data.certificateEnabled},
                certificate_auto_issue = ${data.certificateEnabled && data.certificateAutoIssue},
                certificate_number_prefix = ${data.certificateNumberPrefix},
                certificate_start_number = CASE WHEN ${data.certificateStartNumber !== undefined} THEN ${data.certificateStartNumber || null} ELSE certificate_start_number END,
                passing_score = ${data.passingScore},
                training_type = ${data.trainingType},
                target_opd = ${data.targetOpd || null},
                attendance_threshold = ${data.attendanceThreshold},
                documentation_url = CASE WHEN ${data.documentationUrl !== undefined} THEN ${data.documentationUrl || null} ELSE documentation_url END,
                organizer_name = ${data.organizerName ? sanitizePlainText(data.organizerName) : null},
                delivery_mode = ${data.deliveryMode},
                location_name = ${data.deliveryMode === "daring" ? null : (data.locationName ? sanitizePlainText(data.locationName) : null)},
                access_mode = ${data.accessMode},
                passcode = ${data.accessMode === "passcode" ? (data.passcode?.trim() || null) : null},
                evaluation_config = CASE WHEN ${hasEvalConfig} THEN ${evalConfigJson}::jsonb ELSE evaluation_config END,
                status = ${data.status},
                updated_at = ${now}
            WHERE id = ${id}
        `;
        revalidatePath("/admin/courses");
        revalidatePath(`/admin/courses/${id}/edit`);
        revalidatePath(`/courses/${id}`);
        revalidatePath("/search");
        revalidatePath("/");
        return { success: true };
    } catch (err) {
        console.error("Failed to update course:", err);
        return { success: false, error: "Gagal memperbarui kursus." };
    }
}

export async function updateCourseDocumentationUrl(courseId: string, rawUrl: string) {
    try {
        await requireCourseEditor(courseId);
        const trimmed = String(rawUrl || "").trim();
        if (trimmed) {
            let valid = false;
            try {
                const parsed = new URL(trimmed);
                valid = parsed.protocol === "http:" || parsed.protocol === "https:";
            } catch {
                valid = false;
            }
            if (!valid || trimmed.length > 2048) {
                return { success: false, error: "Link dokumentasi harus berupa URL http:// atau https:// yang valid." };
            }
        }
        await sql`
            UPDATE courses
            SET documentation_url = ${trimmed || null},
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ${courseId}
        `;
        revalidatePath(`/learn/${courseId}`);
        revalidatePath(`/admin/courses/${courseId}/content`);
        return { success: true };
    } catch (err) {
        console.error("Failed to update documentation URL:", err);
        return { success: false, error: "Gagal menyimpan link dokumentasi." };
    }
}

export async function getCertificateSettings() {
    try {
        const rows = await sql`SELECT type, settings FROM certificate_settings`;
        const result: Record<string, unknown> = {};

        for (const row of rows) {
            const rowSettings = (row.settings as Record<string, unknown>) || {};
            // If the row contains nested types like { sertifikat: { ... } }, merge them
            if (rowSettings.sertifikat || rowSettings.surat_keterangan || rowSettings.sttp) {
                Object.assign(result, rowSettings);
            } else if (row.type) {
                result[row.type as string] = rowSettings;
            }
        }
        return result;
    } catch {
        return {};
    }
}

export async function updateCertificateSettings(settings: unknown) {
    try {
        await requireAdminSession();
        const parsed = certificateSettingsSchema.safeParse(settings);
        if (!parsed.success) {
            console.error("Certificate settings validation failed:", parsed.error);
            return { success: false, error: "Konfigurasi template tidak valid." };
        }

        const data = parsed.data as Record<string, unknown>;

        // Save both to the aggregate 'sertifikat' row for legacy readers and to individual type rows
        await sql`
            INSERT INTO certificate_settings (type, settings)
            VALUES ('sertifikat', ${JSON.stringify(data)})
            ON CONFLICT (type) DO UPDATE SET settings = EXCLUDED.settings
        `;

        for (const type of ["sertifikat", "surat_keterangan", "sttp"]) {
            if (data[type]) {
                await sql`
                    INSERT INTO certificate_settings (type, settings)
                    VALUES (${type}, ${JSON.stringify(data[type])})
                    ON CONFLICT (type) DO UPDATE SET settings = EXCLUDED.settings
                `;
            }
        }

        return { success: true };
    } catch (err) {
        console.error("Failed to update certificate settings:", err);
        return { success: false, error: "Gagal memperbarui pengaturan." };
    }
}

export async function getCertificateGlobalSequence() {
    try {
        await requireAdminSession();
        const webinarSeq = await sql`
            SELECT last_value, is_called 
            FROM pg_sequences 
            WHERE sequencename = 'webinar_certificate_number_seq'
        `;
        const courseSeq = await sql`
            SELECT last_value, is_called 
            FROM pg_sequences 
            WHERE sequencename = 'course_certificate_number_seq'
        `;
        const numberingRow = await sql`
            SELECT settings 
            FROM certificate_settings 
            WHERE type = 'global_numbering' 
            LIMIT 1
        `;

        const wLast = webinarSeq[0]?.last_value ? Number(webinarSeq[0].last_value) : 1;
        const wCalled = webinarSeq[0]?.is_called ?? false;
        const wNext = wCalled ? wLast + 1 : wLast;

        const cLast = courseSeq[0]?.last_value ? Number(courseSeq[0].last_value) : 1;
        const cCalled = courseSeq[0]?.is_called ?? false;
        const cNext = cCalled ? cLast + 1 : cLast;

        return {
            success: true,
            webinar: {
                currentValue: wLast,
                nextValue: wNext,
                isCalled: wCalled,
            },
            course: {
                currentValue: cLast,
                nextValue: cNext,
                isCalled: cCalled,
            },
            format: (numberingRow[0]?.settings as {
                classificationCode?: string;
                institutionCode?: string;
                delimiter?: string;
            }) || {
                classificationCode: '800.2.5',
                institutionCode: 'BPSDM',
                delimiter: '/',
            },
        };
    } catch (err) {
        console.error("Failed to get certificate global sequence:", err);
        return {
            success: false,
            error: "Gagal memuat status nomor sertifikat global.",
            webinar: { currentValue: 1, nextValue: 1, isCalled: false },
            course: { currentValue: 1, nextValue: 1, isCalled: false },
            format: { classificationCode: '800.2.5', institutionCode: 'BPSDM', delimiter: '/' },
        };
    }
}

export async function updateCertificateGlobalSequence(type: 'webinar' | 'course', nextValue: number) {
    try {
        await requireAdminSession();
        const num = Math.floor(Number(nextValue));
        if (Number.isNaN(num) || num < 1 || num > 999_999_999) {
            return { success: false, error: "Nomor awal sertifikat harus bilangan bulat positif (minimal 1)." };
        }

        const seqName = type === 'webinar' ? 'webinar_certificate_number_seq' : 'course_certificate_number_seq';
        // When is_called is false, nextval() will return the exact nextValue.
        await sql.query(`SELECT setval('${seqName}', ${num}, false)`);

        revalidatePath('/admin/certificates');
        revalidatePath('/admin/webinars');
        return { success: true };
    } catch (err) {
        console.error(`Failed to update ${type} certificate sequence:`, err);
        return { success: false, error: "Gagal memperbarui urutan nomor sertifikat." };
    }
}

export async function updateCertificateGlobalFormat(format: {
    classificationCode?: string;
    institutionCode?: string;
    delimiter?: string;
}) {
    try {
        await requireAdminSession();
        const cleanFormat = {
            classificationCode: String(format.classificationCode || '800.2.5').trim(),
            institutionCode: String(format.institutionCode || 'BPSDM').trim(),
            delimiter: '/',
        };

        await sql`
            INSERT INTO certificate_settings (type, settings)
            VALUES ('global_numbering', ${JSON.stringify(cleanFormat)}::jsonb)
            ON CONFLICT (type) DO UPDATE SET settings = EXCLUDED.settings
        `;

        revalidatePath('/admin/certificates');
        return { success: true };
    } catch (err) {
        console.error("Failed to update global certificate format:", err);
        return { success: false, error: "Gagal memperbarui format penomoran sertifikat." };
    }
}

// ------------------------------------------------------------------------------------------------
// INTEGRASI SATU PINTU (ASN LEARNING PASSPORT) — ADMIN ACTIONS & SECURITY
// ------------------------------------------------------------------------------------------------

function maskApiKey(key: string | null | undefined): string {
    if (!key) return '';
    const trimmed = key.trim();
    if (trimmed.length <= 8) return '••••••••';
    const prefix = trimmed.startsWith('asnlp_live_') ? 'asnlp_live_' : trimmed.slice(0, 4);
    const suffix = trimmed.slice(-4);
    return `${prefix}••••••••••••••••${suffix}`;
}

function validateAndSanitizeUrl(rawUrl: string): { valid: boolean; url?: string; error?: string } {
    if (!rawUrl || typeof rawUrl !== 'string') {
        return { valid: false, error: 'URL endpoint wajib diisi.' };
    }
    const trimmed = rawUrl.trim();
    if (trimmed.length > 255) {
        return { valid: false, error: 'URL terlalu panjang (maksimal 255 karakter).' };
    }

    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return { valid: false, error: 'Protokol URL harus HTTP atau HTTPS.' };
        }

        // Anti-SSRF (Server-Side Request Forgery) protection
        const host = parsed.hostname.toLowerCase();
        const isProd = process.env.NODE_ENV === 'production';
        if (host === '169.254.169.254' || host === '0.0.0.0') {
            return { valid: false, error: 'Alamat IP internal / cloud metadata tidak diizinkan.' };
        }
        if (isProd && (host === 'localhost' || host === '127.0.0.1')) {
            return { valid: false, error: 'Target localhost tidak diizinkan pada environment produksi.' };
        }

        return { valid: true, url: `${parsed.protocol}//${parsed.host}` };
    } catch {
        return { valid: false, error: 'Format URL tidak valid.' };
    }
}

export async function getPassportIntegrationSettings() {
    try {
        await requireAdminSession();

        const dbRow = await sql`
            SELECT settings FROM certificate_settings WHERE type = 'passport_integration' LIMIT 1
        `;
        const dbSettings = dbRow[0]?.settings as {
            apiUrl?: string;
            apiKey?: string;
            enabled?: boolean;
            updatedAt?: string;
            updatedBy?: string;
        } | undefined;

        const envUrl = process.env.PASSPORT_API_URL?.trim();
        const envKey = process.env.PASSPORT_API_KEY?.trim();

        if (dbSettings && typeof dbSettings === 'object' && dbSettings.apiUrl) {
            return {
                success: true,
                enabled: dbSettings.enabled !== false,
                apiUrl: dbSettings.apiUrl,
                maskedApiKey: maskApiKey(dbSettings.apiKey),
                hasApiKey: Boolean(dbSettings.apiKey),
                source: 'database' as const,
                updatedAt: dbSettings.updatedAt || null,
                updatedBy: dbSettings.updatedBy || null,
            };
        }

        if (envUrl && envKey) {
            return {
                success: true,
                enabled: true,
                apiUrl: envUrl,
                maskedApiKey: maskApiKey(envKey),
                hasApiKey: true,
                source: 'env' as const,
                updatedAt: null,
                updatedBy: 'Environment Variable (.env)',
            };
        }

        return {
            success: true,
            enabled: false,
            apiUrl: 'https://api.learningpassport.space',
            maskedApiKey: '',
            hasApiKey: false,
            source: 'none' as const,
            updatedAt: null,
            updatedBy: null,
        };
    } catch (err) {
        console.error("Failed to get passport integration settings:", err);
        return {
            success: false,
            error: "Gagal memuat pengaturan integrasi Satu Pintu.",
        };
    }
}

export async function savePassportIntegrationSettings(data: {
    apiUrl: string;
    apiKey?: string;
    enabled: boolean;
}) {
    try {
        const session = await requireAdminSession();

        const urlValidation = validateAndSanitizeUrl(data.apiUrl);
        if (!urlValidation.valid || !urlValidation.url) {
            return { success: false, error: urlValidation.error || 'URL tidak valid.' };
        }

        // Ambil existing settings dari database
        const existingRow = await sql`
            SELECT settings FROM certificate_settings WHERE type = 'passport_integration' LIMIT 1
        `;
        const existing = (existingRow[0]?.settings as Record<string, unknown>) || {};
        let finalApiKey = (existing.apiKey as string) || process.env.PASSPORT_API_KEY || '';

        // Jika user menginputkan API Key baru (bukan string mask '••••')
        if (data.apiKey && !data.apiKey.includes('•')) {
            const cleanKey = data.apiKey.trim();
            if (cleanKey.length < 20 || cleanKey.length > 128) {
                return { success: false, error: 'Panjang API Key tidak valid (harus 20-128 karakter).' };
            }
            if (!cleanKey.startsWith('asnlp_')) {
                return { success: false, error: 'API Key harus diawali dengan awalan resmi "asnlp_".' };
            }
            finalApiKey = cleanKey;
        }

        if (data.enabled && !finalApiKey) {
            return { success: false, error: 'API Key wajib diisi jika integrasi diaktifkan.' };
        }

        const newSettings = {
            apiUrl: urlValidation.url,
            apiKey: finalApiKey,
            enabled: Boolean(data.enabled),
            updatedAt: new Date().toISOString(),
            updatedBy: session.user.email || session.user.name || 'Admin',
        };

        await sql`
            INSERT INTO certificate_settings (type, settings)
            VALUES ('passport_integration', ${JSON.stringify(newSettings)}::jsonb)
            ON CONFLICT (type) DO UPDATE SET settings = EXCLUDED.settings
        `;

        revalidatePath('/admin/certificates');
        return {
            success: true,
            maskedApiKey: maskApiKey(finalApiKey),
        };
    } catch (err) {
        console.error("Failed to save passport integration settings:", err);
        return { success: false, error: "Gagal menyimpan konfigurasi integrasi." };
    }
}

export async function testPassportIntegrationConnection(data: {
    apiUrl?: string;
    apiKey?: string;
}) {
    try {
        await requireAdminSession();

        // 1. Dapatkan URL target
        let targetUrl = data.apiUrl?.trim();
        let targetKey = data.apiKey?.trim();

        if (!targetUrl || !targetKey || targetKey.includes('•')) {
            const current = await sql`
                SELECT settings FROM certificate_settings WHERE type = 'passport_integration' LIMIT 1
            `;
            const currentSettings = current[0]?.settings as { apiUrl?: string; apiKey?: string } | undefined;
            if (!targetUrl) targetUrl = currentSettings?.apiUrl || process.env.PASSPORT_API_URL || '';
            if (!targetKey || targetKey.includes('•')) {
                targetKey = currentSettings?.apiKey || process.env.PASSPORT_API_KEY || '';
            }
        }

        const urlValidation = validateAndSanitizeUrl(targetUrl);
        if (!urlValidation.valid || !urlValidation.url) {
            return { success: false, error: urlValidation.error || 'URL server tidak valid.' };
        }
        if (!targetKey) {
            return { success: false, error: 'API Key belum diisi.' };
        }

        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 4000); // 4s timeout

        const endpoint = `${urlValidation.url}/api/alumni/external/issue-number`;

        const testPayload = {
            trainingName: "Uji Koneksi Healthcheck CorpuKU",
            batchCode: "PING",
            category: "Teknis",
            trainingType: "Webinar",
            jp: 2,
            startDate: new Date().toISOString().slice(0, 10),
            endDate: new Date().toISOString().slice(0, 10),
            participants: [],
        };

        const res = await fetch(endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-api-key': targetKey,
            },
            body: JSON.stringify(testPayload),
            signal: controller.signal,
        });

        clearTimeout(timeoutId);

        if (res.ok) {
            return {
                success: true,
                message: "Koneksi berhasil! Server ASN Learning Passport online dan API Key terverifikasi valid.",
                status: res.status,
            };
        } else if (res.status === 401 || res.status === 403) {
            return {
                success: false,
                error: `Autentikasi ditolak (HTTP ${res.status}): API Key tidak valid atau scope izin kurang.`,
                status: res.status,
            };
        } else if (res.status === 404) {
            return {
                success: false,
                error: `Endpoint tidak ditemukan (HTTP 404) di: ${endpoint}. Pastikan URL mengarah ke backend Passport yang benar.`,
                status: res.status,
            };
        } else {
            const text = await res.text().catch(() => '');
            return {
                success: false,
                error: `Server merespons kode HTTP ${res.status}: ${text.slice(0, 150)}`,
                status: res.status,
            };
        }
    } catch (err: unknown) {
        if (err instanceof Error && err.name === 'AbortError') {
            return { success: false, error: "Koneksi timeout (server tidak merespons dalam 4 detik)." };
        }
        return {
            success: false,
            error: `Tidak dapat menghubungi server: ${err instanceof Error ? err.message : 'Network unreachable'}.`,
        };
    }
}
