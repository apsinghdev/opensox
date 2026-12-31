import { notFound } from "next/navigation";
import { getSheetModules } from "@/data/sheet";
import { SheetModuleHeader } from "@/components/sheet/SheetModuleHeader";
import { SheetContentRenderer } from "@/components/sheet/SheetContentRenderer";
import styles from "./sheet-content.module.css";
import { canonicalMetadata } from "@/lib/seo";
import Link from 'next/link';

interface PageProps {
  params: Promise<{ moduleId: string }>;
}

export async function generateMetadata({ params }: PageProps) {
  const { moduleId } = await params;
  const sheetModule = getSheetModules().find((module) => module.id === moduleId);
  if (!sheetModule || sheetModule.comingSoon) notFound();
  return canonicalMetadata(`/sheet/${sheetModule.id}`);
}

export default async function SheetModulePage({ params }: PageProps) {
  const { moduleId } = await params;
  const sheetModules = getSheetModules();
  const sheetModule = sheetModules.find((m) => m.id === moduleId);

  if (!sheetModule || sheetModule.comingSoon) {
    notFound();
  }
  const availableModules=sheetModules.filter((m)=>!m.comingSoon);
  const currentIndex=availableModules.findIndex((m=>m.id==moduleId));
  const prevModule= (currentIndex>0)? availableModules[currentIndex-1] : null;
  const nextModule=(currentIndex>=0 && currentIndex< availableModules.length-1) ?availableModules[currentIndex+1]:null;
  return (
    <>
      <div className="min-h-screen bg-surface-primary">
        <div className="max-w-4xl mx-auto px-4 py-8 md:px-8">
          <SheetModuleHeader
            moduleName={sheetModule.name}
            docContent={sheetModule.docContent}
          />
          <article>
            <header className="mb-8">
              <h1 className="text-3xl md:text-4xl font-bold text-text-primary mb-4">
                {sheetModule.name}
              </h1>
              {sheetModule.videoUrl && (
                <div className="mb-6">
                  <a
                    href={sheetModule.videoUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-2 text-brand-purple-light hover:text-brand-purple transition-colors"
                  >
                    <svg
                      className="w-5 h-5"
                      fill="currentColor"
                      viewBox="0 0 24 24"
                    >
                      <path d="M23.498 6.186a3.016 3.016 0 0 0-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.505A3.017 3.017 0 0 0 .502 6.186C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 0 0 2.122 2.136c1.871.505 9.376.505 9.376.505s7.505 0 9.377-.505a3.015 3.015 0 0 0 2.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z" />
                    </svg>
                    <span>watch video</span>
                  </a>
                </div>
              )}
            </header>

            <SheetContentRenderer
              className={styles.sheetContent}
              content={sheetModule.docContent}
            />
            {(prevModule || nextModule) && (
            <nav
              aria-label="Module navigation"
              className="mt-12 pt-6 border-t border-white/10 flex items-center justify-between gap-4"
            >
              {prevModule ? (
                <Link
                  href={`/sheet/${prevModule.id}`}
                  className="text-brand-purple-light hover:text-brand-purple transition-colors"
                >
                  ← Previous: {prevModule.name}
                </Link>
              ) : (
                <div />
              )}

              {nextModule && (
                <Link
                  href={`/sheet/${nextModule.id}`}
                  className="text-brand-purple-light hover:text-brand-purple transition-colors text-right"
                >
                  Next: {nextModule.name} →
                </Link>
              )}
            </nav>
          )}
          </article>
        </div>
      </div>
    </>
  );
}
