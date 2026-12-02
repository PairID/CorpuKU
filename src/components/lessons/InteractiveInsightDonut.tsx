"use client";

import { useRef, type RefObject } from "react";
import { motion, useInView } from "framer-motion";

export interface DonutSegmentItem {
    name: string;
    percent: number;
    done: boolean;
}

interface InteractiveInsightDonutProps {
    items: DonutSegmentItem[];
    scrollRootRef?: RefObject<HTMLDivElement | null>;
}

// 5 segmen warna persis seperti referensi InteractiveInsightDonut:
// Biru -> Hijau -> Ungu -> Pink -> Oranye
const RING_SEGMENTS = [
    { start: "#3B82F6", end: "#6366F1", weight: 32 }, // Biru
    { start: "#22C55E", end: "#4ADE80", weight: 25 }, // Hijau
    { start: "#8B5CF6", end: "#7C3AED", weight: 19 }, // Ungu
    { start: "#EC4899", end: "#F43F5E", weight: 12 }, // Pink
    { start: "#F59E0B", end: "#F97316", weight: 12 }, // Oranye
];

function arcPath(cx: number, cy: number, r: number, startDeg: number, endDeg: number) {
    const r1 = (startDeg * Math.PI) / 180;
    const r2 = (endDeg * Math.PI) / 180;
    const x1 = cx + r * Math.cos(r1);
    const y1 = cy + r * Math.sin(r1);
    const x2 = cx + r * Math.cos(r2);
    const y2 = cy + r * Math.sin(r2);
    const largeArc = endDeg - startDeg > 180 ? 1 : 0;
    return `M ${x1} ${y1} A ${r} ${r} 0 ${largeArc} 1 ${x2} ${y2}`;
}

export default function InteractiveInsightDonut({
    items,
    scrollRootRef,
}: InteractiveInsightDonutProps) {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const isInView = useInView(containerRef, {
        root: scrollRootRef,
        once: true,
        amount: 0.35,
    });

    const size = 100;
    const center = size / 2;
    const thickness = 14;
    const radius = center - thickness / 2 - 2;

    return (
        <div
            ref={containerRef}
            className={`w-full grid gap-1.5 sm:gap-5 justify-items-center ${
                items.length === 4 ? "grid-cols-4" : "grid-cols-2 max-w-xs mx-auto"
            }`}
        >
            {items.map((item, idx) => {
                const clamped = Math.min(100, Math.max(0, Math.round(item.percent)));
                const targetTotalAngle = (clamped / 100) * 360;

                // Bangun segmen melingkar dengan ujung bulat (round cap) yang saling menyambung rapi
                let accWeight = 0;
                const activeArcs = RING_SEGMENTS.map((seg, sIdx) => {
                    const segStartPct = accWeight;
                    accWeight += seg.weight;
                    const segStartDeg = -90 + (segStartPct / 100) * 360;
                    const segFullEndDeg = -90 + (accWeight / 100) * 360;
                    const maxReachDeg = -90 + targetTotalAngle;

                    if (maxReachDeg <= segStartDeg) {
                        return null;
                    }
                    const segEndDeg = Math.min(segFullEndDeg, maxReachDeg);
                    if (segEndDeg - segStartDeg < 2) {
                        return null;
                    }

                    return {
                        key: `${item.name}-seg-${sIdx}`,
                        gradId: `seg-grad-${idx}-${sIdx}`,
                        d: arcPath(center, center, radius, segStartDeg, segEndDeg),
                        startColor: seg.start,
                        endColor: seg.end,
                        sIdx,
                    };
                }).filter((x): x is NonNullable<typeof x> => x !== null);

                return (
                    <motion.div
                        key={item.name}
                        initial={{ opacity: 0, scale: 0.9, y: 10 }}
                        animate={isInView ? { opacity: 1, scale: 1, y: 0 } : { opacity: 0, scale: 0.9, y: 10 }}
                        whileHover={{ y: -3, scale: 1.05 }}
                        transition={{
                            type: "spring",
                            stiffness: 260,
                            damping: 20,
                            delay: idx * 0.07,
                        }}
                        className="flex flex-col items-center gap-1 sm:gap-2 min-w-0"
                    >
                        <span className="text-[9px] sm:text-xs font-bold text-oxford-800 dark:text-oxford-100 tracking-normal sm:tracking-wide truncate max-w-full">
                            {item.name}
                        </span>
                        <div className="relative w-12 h-12 sm:w-16 sm:h-16">
                            <svg className="w-full h-full overflow-visible" viewBox={`0 0 ${size} ${size}`}>
                                <defs>
                                    {activeArcs.map((arc) => (
                                        <linearGradient
                                            key={arc.gradId}
                                            id={arc.gradId}
                                            x1="0%"
                                            y1="0%"
                                            x2="100%"
                                            y2="100%"
                                        >
                                            <stop offset="0%" stopColor={arc.startColor} />
                                            <stop offset="100%" stopColor={arc.endColor} />
                                        </linearGradient>
                                    ))}
                                </defs>

                                {/* Track background */}
                                <circle
                                    cx={center}
                                    cy={center}
                                    r={radius}
                                    fill="none"
                                    stroke="currentColor"
                                    strokeWidth={thickness}
                                    className="text-oxford-200/75 dark:text-oxford-800/80"
                                />

                                {/* Segmen warna-warni berujung bulat */}
                                {activeArcs.map((arc) => (
                                    <motion.path
                                        key={arc.key}
                                        d={arc.d}
                                        fill="none"
                                        stroke={`url(#${arc.gradId})`}
                                        strokeWidth={thickness}
                                        strokeLinecap="round"
                                        initial={{ pathLength: 0, opacity: 0 }}
                                        animate={
                                            isInView
                                                ? { pathLength: 1, opacity: 1 }
                                                : { pathLength: 0, opacity: 0 }
                                        }
                                        transition={{
                                            duration: 0.55,
                                            delay: idx * 0.08 + arc.sIdx * 0.07,
                                            ease: "easeOut",
                                        }}
                                    />
                                ))}
                            </svg>

                            <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
                                <span className="text-[9px] sm:text-xs font-extrabold font-sans text-oxford-900 dark:text-white">
                                    {clamped}%
                                </span>
                            </div>
                        </div>
                    </motion.div>
                );
            })}
        </div>
    );
}
