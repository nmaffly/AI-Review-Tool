import { useState, useRef, useCallback, useEffect } from "react";

const STEPS = ["Sources", "Outline", "Generate", "Draft"];
const WELCOME_STEP = -1;
const SUMMARY_CONCURRENCY = 4;
const PROJECT_DB_NAME = "review-paper-architect";
const PROJECT_STORE_NAME = "projects";
const PROJECT_DB_VERSION = 1;
const MAX_RECENT_PROJECTS = 8;
const PDFJS_VERSION = "3.11.174";
const PDFJS_BASE_URL = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}`;
const PDFJS_BUILD_URL = `${PDFJS_BASE_URL}/build/pdf.min.js`;
const PDFJS_WORKER_URL = `${PDFJS_BASE_URL}/build/pdf.worker.min.js`;
const PDFJS_STANDARD_FONTS_URL = `${PDFJS_BASE_URL}/standard_fonts/`;
const API_BASE_URL = (() => {
  const configured = import.meta.env.VITE_API_BASE_URL;
  if (configured) return configured.replace(/\/$/, "");

  return "";
})();

// Load PDF.js from CDN
const loadPdfJs = (() => {
  let promise = null;
  return () => {
    if (promise) return promise;
    promise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = PDFJS_BUILD_URL;
      script.onload = () => {
        window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL;
        resolve(window.pdfjsLib);
      };
      script.onerror = () => reject(new Error("Failed to load PDF.js"));
      document.head.appendChild(script);
    });
    return promise;
  };
})();

const extractTextFromPdf = async (file) => {
  const pdfjsLib = await loadPdfJs();
  const arrayBuffer = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({
    data: arrayBuffer,
    standardFontDataUrl: PDFJS_STANDARD_FONTS_URL,
  }).promise;
  const pages = [];

  for (let i = 1; i <= pdf.numPages; i += 1) {
    const page = await pdf.getPage(i);
    const content = await page.getTextContent();
    const text = content.items.map((item) => item.str).join(" ");
    if (text.trim()) pages.push(`[Page ${i}]\n${text}`);
  }

  return pages.join("\n\n");
};

const truncateText = (text, maxChars = 150000) =>
  text.length > maxChars
    ? `${text.slice(0, maxChars)}\n\n[...truncated due to length...]`
    : text;

const apiUrl = (path) => `${API_BASE_URL}${path}`;

const openProjectDb = () =>
  new Promise((resolve, reject) => {
    const request = indexedDB.open(PROJECT_DB_NAME, PROJECT_DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(PROJECT_STORE_NAME)) {
        db.createObjectStore(PROJECT_STORE_NAME, { keyPath: "id" });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

const runProjectStore = async (mode, callback) => {
  const db = await openProjectDb();

  return new Promise((resolve, reject) => {
    const tx = db.transaction(PROJECT_STORE_NAME, mode);
    const store = tx.objectStore(PROJECT_STORE_NAME);
    const request = callback(store);

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    tx.oncomplete = () => db.close();
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
};

const listProjects = async () => {
  const projects = await runProjectStore("readonly", (store) => store.getAll());
  return projects.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
};

const saveProject = (project) =>
  runProjectStore("readwrite", (store) => store.put(project));

const deleteProject = (id) =>
  runProjectStore("readwrite", (store) => store.delete(id));

const formatProjectTime = (iso) =>
  new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(iso));

const getProjectSources = (project) => project.sourceMeta || project.fileMeta || [];

const defaultProjectTitle = (files, summaries) => {
  const sourceNames = files.length > 0
    ? files.map((file) => file.name)
    : summaries.map((summary) => summary.name).filter(Boolean);

  if (sourceNames.length === 0) return "Untitled review";
  if (sourceNames.length === 1) return sourceNames[0].replace(/\.pdf$/i, "");
  return `${sourceNames[0].replace(/\.pdf$/i, "")} + ${sourceNames.length - 1} more`;
};

const buildPubMedSummary = (paper) => [
  `CITATION: ${paper.authors || "Unknown authors"}${paper.year ? `, ${paper.year}` : ""}. ${paper.title || "Untitled"}. ${paper.journal || "Unknown journal"}.`,
  "STUDY TYPE: PubMed indexed article",
  `OBJECTIVE: ${paper.abstract && paper.abstract !== "No abstract available" ? paper.abstract : "No abstract was available from PubMed."}`,
  `METHODS: ${paper.abstract && paper.abstract !== "No abstract available" ? paper.abstract : "Review the full article for methods details."}`,
  `KEY FINDINGS: ${paper.abstract && paper.abstract !== "No abstract available" ? paper.abstract : "Review the full article for key findings."}`,
  "CONCLUSIONS: Use the PubMed abstract and full article to verify conclusions before final submission.",
  "LIMITATIONS: PubMed metadata may only include the abstract, not full-text methods, results, or limitations.",
  `RELEVANCE: PubMed, PMID ${paper.pmid || "unknown"}${paper.doi ? `, DOI ${paper.doi}` : ""}`,
].join("\n");

export default function ReviewPaperTool() {
  const [step, setStep] = useState(WELCOME_STEP);
  const [files, setFiles] = useState([]);
  const [outline, setOutline] = useState([
    { id: 1, title: "Introduction", description: "Background, significance, and scope of the review" },
    { id: 2, title: "Methods", description: "Search strategy, inclusion/exclusion criteria" },
  ]);
  const [nextId, setNextId] = useState(3);
  const [generating, setGenerating] = useState(false);
  const [phase, setPhase] = useState("");
  const [progress, setProgress] = useState({ current: 0, total: 0, section: "" });
  const [summaries, setSummaries] = useState([]);
  const [draft, setDraft] = useState([]);
  const [error, setError] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const [expandedSummary, setExpandedSummary] = useState(null);
  const [copied, setCopied] = useState(false);
  const [recentProjects, setRecentProjects] = useState([]);
  const [currentProjectId, setCurrentProjectId] = useState("");
  const [savingProject, setSavingProject] = useState(false);
  const [pubmedQuery, setPubmedQuery] = useState("");
  const [pubmedLoading, setPubmedLoading] = useState(false);
  const [pubmedResult, setPubmedResult] = useState(null);
  const [savedSummariesOpen, setSavedSummariesOpen] = useState(false);
  const loadingProjectRef = useRef(false);
  const fileInputRef = useRef(null);

  useEffect(() => {
    loadPdfJs().catch(() => {});
  }, []);

  useEffect(() => {
    listProjects()
      .then((projects) => setRecentProjects(projects.slice(0, MAX_RECENT_PROJECTS)))
      .catch(() => {});
  }, []);

  const persistCurrentProject = useCallback(async () => {
    if (loadingProjectRef.current || (files.length === 0 && summaries.length === 0)) return;

    const now = new Date().toISOString();
    const id = currentProjectId || crypto.randomUUID();
    const sourceMeta = summaries.length > 0
      ? summaries.map((summary) => ({
          name: summary.name,
          cacheHit: Boolean(summary.cacheHit),
          cachedAt: summary.cachedAt || null,
        }))
      : files.map((file) => ({
          name: file.name,
          size: file.size,
          type: file.type,
          lastModified: file.lastModified,
        }));
    const project = {
      id,
      title: defaultProjectTitle(files, summaries),
      sourceMeta,
      outline,
      nextId,
      summaries,
      draft,
      step,
      updatedAt: now,
    };

    setSavingProject(true);
    await saveProject(project);
    setCurrentProjectId(id);
    setRecentProjects((prev) => {
      const withoutSaved = prev.filter((p) => p.id !== id);
      return [project, ...withoutSaved].slice(0, MAX_RECENT_PROJECTS);
    });
    setSavingProject(false);
  }, [currentProjectId, draft, files, nextId, outline, step, summaries]);

  useEffect(() => {
    if ((files.length === 0 && summaries.length === 0) || loadingProjectRef.current) return undefined;
    const timer = setTimeout(() => {
      persistCurrentProject().catch((err) => {
        setError(err?.message || "Could not save recent project.");
        setSavingProject(false);
      });
    }, 700);

    return () => clearTimeout(timer);
  }, [draft, files, outline, persistCurrentProject, step, summaries]);

  const loadProject = async (projectId) => {
    const project = await runProjectStore("readonly", (store) => store.get(projectId));
    if (!project) return;

    loadingProjectRef.current = true;
    setCurrentProjectId(project.id);
    setFiles([]);
    setOutline(project.outline || []);
    setNextId(project.nextId || Math.max(0, ...(project.outline || []).map((s) => s.id || 0)) + 1);
    setSummaries(project.summaries || []);
    setDraft(project.draft || []);
    setStep(project.draft?.length ? 3 : project.summaries?.length ? 1 : project.step || 0);
    setPhase("");
    setProgress({ current: 0, total: 0, section: "" });
    setError("");
    setExpandedSummary(null);
    setTimeout(() => {
      loadingProjectRef.current = false;
    }, 0);
  };

  const startNewProject = () => {
    loadingProjectRef.current = true;
    setCurrentProjectId("");
    setFiles([]);
    setOutline([
      { id: 1, title: "Introduction", description: "Background, significance, and scope of the review" },
      { id: 2, title: "Methods", description: "Search strategy, inclusion/exclusion criteria" },
    ]);
    setNextId(3);
    setSummaries([]);
    setDraft([]);
    setStep(0);
    setPhase("");
    setProgress({ current: 0, total: 0, section: "" });
    setError("");
    setExpandedSummary(null);
    setPubmedQuery("");
    setPubmedResult(null);
    setSavedSummariesOpen(false);
    setTimeout(() => {
      loadingProjectRef.current = false;
    }, 0);
  };

  const removeProject = async (projectId) => {
    await deleteProject(projectId);
    setRecentProjects((prev) => prev.filter((p) => p.id !== projectId));
    if (currentProjectId === projectId) setCurrentProjectId("");
  };

  const handleFiles = useCallback((newFiles) => {
    const pdfs = Array.from(newFiles).filter(
      (f) => f.type === "application/pdf" || f.name.endsWith(".pdf")
    );

    if (pdfs.length === 0) {
      setError("Please upload PDF files only.");
      return;
    }

    setError("");
    setFiles((prev) => [...prev, ...pdfs]);
  }, []);

  const removeFile = (idx) => setFiles((prev) => prev.filter((_, i) => i !== idx));
  const onDrop = (e) => {
    e.preventDefault();
    setDragOver(false);
    handleFiles(e.dataTransfer.files);
  };

  const addSection = () => {
    setOutline((prev) => [...prev, { id: nextId, title: "", description: "" }]);
    setNextId((n) => n + 1);
  };

  const updateSection = (id, field, value) => {
    setOutline((prev) => prev.map((section) => (
      section.id === id ? { ...section, [field]: value } : section
    )));
  };

  const removeSection = (id) => {
    if (outline.length <= 1) return;
    setOutline((prev) => prev.filter((section) => section.id !== id));
  };

  const moveSection = (idx, dir) => {
    const nextOutline = [...outline];
    const target = idx + dir;
    if (target < 0 || target >= nextOutline.length) return;
    [nextOutline[idx], nextOutline[target]] = [nextOutline[target], nextOutline[idx]];
    setOutline(nextOutline);
  };

  const extractSummary = async (file) => {
    const rawText = truncateText(await extractTextFromPdf(file));
    const resp = await fetch(apiUrl("/api/summarize"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: rawText, fileName: file.name }),
    });

    if (!resp.ok) {
      const e = await resp.json().catch(() => ({}));
      throw new Error(e?.error || `Summary request failed for ${file.name}`);
    }

    const data = await resp.json();
    return {
      summary: data.summary,
      cacheHit: Boolean(data.cacheHit),
      cachedAt: data.cachedAt || null,
    };
  };

  const searchPubMed = async (event) => {
    event.preventDefault();
    const query = pubmedQuery.trim();
    if (!query) return;

    setPubmedLoading(true);
    setPubmedResult(null);
    setError("");

    try {
      const resp = await fetch(
        apiUrl(`/api/pubmed/search?query=${encodeURIComponent(query)}&maxResults=5`)
      );
      const data = await resp.json().catch(() => ({}));

      if (!resp.ok) {
        throw new Error(data?.error || "PubMed search failed.");
      }

      setPubmedResult(data);
    } catch (err) {
      setError(err.message || "PubMed search failed.");
    } finally {
      setPubmedLoading(false);
    }
  };

  const addPubMedPaper = (paper) => {
    const exists = summaries.some((summary) => summary.pmid && summary.pmid === paper.pmid);
    if (exists) return;

    setSummaries((prev) => [
      ...prev,
      {
        name: `${paper.title || "PubMed article"}${paper.pmid ? ` (PMID ${paper.pmid})` : ""}`,
        summary: buildPubMedSummary(paper),
        cacheHit: false,
        cachedAt: new Date().toISOString(),
        pmid: paper.pmid || null,
        source: "pubmed",
        paper,
      },
    ]);
    setError("");
  };

  const addAllPubMedPapers = () => {
    const papers = pubmedResult?.papers || [];
    papers.forEach(addPubMedPaper);
  };

  const draftSection = async (section, allSummaries, outlineText, previousSections) => {
    const resp = await fetch(apiUrl("/api/draft"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        section,
        summaries: allSummaries,
        outlineText,
        previousSections,
      }),
    });

    if (!resp.ok) {
      const e = await resp.json().catch(() => ({}));
      throw new Error(e?.error || `Draft request failed for ${section.title}`);
    }

    const data = await resp.json();
    return data.content;
  };

  const generate = async () => {
    const savedSummaries = [...summaries];
    const hasFilesToExtract = files.length > 0;

    setGenerating(true);
    setError("");
    setDraft([]);
    setStep(2);

    const extractionCount = hasFilesToExtract ? files.length : 0;
    const totalSteps = extractionCount + outline.length;

    try {
      setPhase(hasFilesToExtract ? "extracting" : "drafting");
      const extracted = new Array(files.length);
      let nextIndex = 0;
      let completed = 0;

      const runSummaryWorker = async () => {
        while (nextIndex < files.length) {
          const currentIndex = nextIndex;
          nextIndex += 1;
          const file = files[currentIndex];

          setProgress({
            current: completed,
            total: totalSteps,
            section: `Extracting: ${file.name}`,
          });

          const result = await extractSummary(file);
          extracted[currentIndex] = {
            name: file.name,
            summary: result.summary,
            cacheHit: result.cacheHit,
            cachedAt: result.cachedAt,
          };
          completed += 1;

          setSummaries([...savedSummaries, ...extracted.filter(Boolean)]);
          setProgress({
            current: completed,
            total: totalSteps,
            section: `Extracted ${completed} of ${files.length} source${files.length === 1 ? "" : "s"}`,
          });
        }
      };

      if (hasFilesToExtract) {
        const workerCount = Math.min(SUMMARY_CONCURRENCY, files.length);
        await Promise.all(
          Array.from({ length: workerCount }, () => runSummaryWorker())
        );
      }

      const sourceSummaries = hasFilesToExtract
        ? [...savedSummaries, ...extracted.filter(Boolean)]
        : savedSummaries;

      setPhase("drafting");
      const outlineText = outline
        .map((s, i) => `${i + 1}. ${s.title}${s.description ? `: ${s.description}` : ""}`)
        .join("\n");
      const results = [];

      for (let i = 0; i < outline.length; i += 1) {
        setProgress({ current: extractionCount + i, total: totalSteps, section: `Drafting: ${outline[i].title}` });
        const prev = results.map((r) => `## ${r.title}\n${r.content}`).join("\n\n");
        const content = await draftSection(outline[i], sourceSummaries, outlineText, prev);
        results.push({ title: outline[i].title, content });
        setDraft([...results]);
      }

      setStep(3);
    } catch (err) {
      setError(err.message || "Generation failed.");
      setStep(1);
    } finally {
      setGenerating(false);
    }
  };

  const doCopy = (text) => {
    navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const copyDraft = () => doCopy(draft.map((s) => `## ${s.title}\n\n${s.content}`).join("\n\n---\n\n"));
  const copySummary = (i) => doCopy(summaries[i].summary);

  const sourceCount = summaries.length || files.length;
  const canGenerate = sourceCount > 0 && outline.length > 0 && outline.every((s) => s.title.trim());
  const progressPct = progress.total > 0 ? ((progress.current + 0.5) / progress.total) * 100 : 0;

  return (
    <div style={S.container}>
      <link href="https://fonts.googleapis.com/css2?family=Newsreader:opsz,wght@6..72,400;6..72,600;6..72,700&family=DM+Sans:wght@400;500;600;700&display=swap" rel="stylesheet" />

      {copied && <div style={S.toast}>Copied to clipboard ✓</div>}

      <div style={S.header}>
        <h1 style={S.title}>Review Paper Architect</h1>
        <p style={S.subtitle}>Upload sources → define structure → generate your draft</p>
        {step !== WELCOME_STEP && (
          <>
            <div style={S.workHeaderActions}>
              <button onClick={() => setStep(WELCOME_STEP)} style={S.sec}>← Projects</button>
              <span style={S.saveState}>{savingProject ? "Saving..." : currentProjectId ? "Saved locally" : ""}</span>
            </div>
            <div style={S.steps}>
              {STEPS.map((label, i) => (
                <div key={label} style={S.stepRow}>
                  <div style={{ ...S.stepDot, ...(i <= step ? S.dotActive : {}), ...(i === step ? S.dotCurrent : {}) }}>
                    {i < step ? "✓" : i + 1}
                  </div>
                  <button
                    onClick={() => setStep(i)}
                    disabled={generating || (i === 2 && step !== 2)}
                    style={{
                      ...S.stepButton,
                      ...(i === step ? S.labelActive : {}),
                      ...(generating || (i === 2 && step !== 2) ? S.stepButtonDisabled : {}),
                    }}
                  >
                    {label}
                  </button>
                  {i < 3 && <div style={S.stepLine} />}
                </div>
              ))}
            </div>
          </>
        )}
      </div>

      {error && (
        <div style={S.error}>
          <span>⚠ {error}</span>
          <button onClick={() => setError("")} style={S.errX}>×</button>
        </div>
      )}

      {step === WELCOME_STEP && (
        <div style={S.welcome}>
          <div style={S.welcomeIntro}>
            <h2 style={S.welcomeTitle}>Welcome back</h2>
            <p style={S.welcomeText}>Open a saved review project or start a clean workspace for a new draft.</p>
            <button onClick={startNewProject} style={S.startBtn}>Start New Project</button>
          </div>

          <div style={S.welcomePanel}>
            <div style={S.recentTop}>
              <span style={S.recentLabel}>Recent projects</span>
              <span style={S.saveState}>{recentProjects.length} saved</span>
            </div>
            {recentProjects.length > 0 ? (
              <div style={S.welcomeRecentList}>
                {recentProjects.map((project) => (
                  <div key={project.id} style={S.welcomeProject}>
                    <button onClick={() => loadProject(project.id)} style={S.welcomeProjectOpen}>
                      <span style={S.projectTitle}>{project.title}</span>
                      <span style={S.projectMeta}>
                        {getProjectSources(project).length || project.summaries?.length || 0} sources • {project.summaries?.length || 0} summaries • {project.draft?.length || 0} draft sections • {formatProjectTime(project.updatedAt)}
                      </span>
                    </button>
                    <button onClick={() => removeProject(project.id)} style={S.projectDelete} title="Remove from recent projects">×</button>
                  </div>
                ))}
              </div>
            ) : (
              <div style={S.emptyProjects}>No recent projects yet.</div>
            )}
          </div>
        </div>
      )}

      {step === 0 && (
        <div style={S.card}>
          <h2 style={S.cardH}>📄 Upload Source Articles</h2>
          <p style={S.cardP}>Add your PDFs. Text is extracted locally in your browser, then sent to your backend for AI processing.</p>
          <form onSubmit={searchPubMed} style={S.pubmedForm}>
            <input
              value={pubmedQuery}
              onChange={(e) => setPubmedQuery(e.target.value)}
              placeholder="Search PubMed"
              style={S.pubmedInput}
            />
            <button
              type="submit"
              disabled={pubmedLoading || !pubmedQuery.trim()}
              style={{ ...S.pubmedButton, ...((pubmedLoading || !pubmedQuery.trim()) ? S.dis : {}) }}
            >
              {pubmedLoading ? "Searching..." : "Search"}
            </button>
          </form>
          {pubmedResult && (
            <div style={S.pubmedResults}>
              <div style={S.pubmedResultsHead}>
                <span style={S.pubmedStatus}>
                  {pubmedResult.papers?.length || 0} PubMed results
                  {pubmedResult.total ? ` of ${pubmedResult.total}` : ""}
                </span>
                {(pubmedResult.papers?.length || 0) > 0 && (
                  <button onClick={addAllPubMedPapers} style={S.pubmedAddAll}>Add All</button>
                )}
              </div>
              {(pubmedResult.papers || []).map((paper) => {
                const added = summaries.some((summary) => summary.pmid && summary.pmid === paper.pmid);
                return (
                  <div key={paper.pmid || paper.title} style={S.pubmedItem}>
                    <div style={S.pubmedItemText}>
                      <h3 style={S.pubmedTitle}>{paper.title}</h3>
                      <p style={S.pubmedMeta}>
                        {paper.authors} • {paper.journal}{paper.year ? ` • ${paper.year}` : ""}{paper.pmid ? ` • PMID ${paper.pmid}` : ""}
                      </p>
                      <p style={S.pubmedAbstract}>{paper.abstract}</p>
                      <div style={S.pubmedLinks}>
                        {paper.pubmedUrl && <a href={paper.pubmedUrl} target="_blank" rel="noreferrer" style={S.pubmedLink}>PubMed</a>}
                        {paper.fullTextUrl && <a href={paper.fullTextUrl} target="_blank" rel="noreferrer" style={S.pubmedLink}>DOI</a>}
                      </div>
                    </div>
                    <button
                      onClick={() => addPubMedPaper(paper)}
                      disabled={added}
                      style={{ ...S.pubmedAdd, ...(added ? S.dis : {}) }}
                    >
                      {added ? "Added" : "Add"}
                    </button>
                  </div>
                );
              })}
            </div>
          )}
          <div
            style={{ ...S.drop, ...(dragOver ? S.dropActive : {}) }}
            onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
            onDragLeave={() => setDragOver(false)}
            onDrop={onDrop}
            onClick={() => fileInputRef.current?.click()}
          >
            <input
              ref={fileInputRef}
              type="file"
              accept=".pdf"
              multiple
              hidden
              onChange={(e) => handleFiles(e.target.files)}
            />
            <div style={{ fontSize: 36 }}>{dragOver ? "📥" : "📁"}</div>
            <p style={S.dropMain}>{dragOver ? "Drop PDFs here" : "Click or drag PDFs here"}</p>
            <p style={S.dropSub}>Multiple files • PDF only</p>
          </div>
          {files.length > 0 && (
            <div style={S.fList}>
              <div style={S.fHead}>{files.length} source{files.length !== 1 && "s"} loaded</div>
              {files.map((f, i) => (
                <div key={f.name + i} style={S.fItem}>
                  <span>📄</span>
                  <span style={S.fName}>{f.name}</span>
                  <span style={S.fSize}>{(f.size / 1024 / 1024).toFixed(1)} MB</span>
                  <button onClick={() => removeFile(i)} style={S.fX}>×</button>
                </div>
              ))}
            </div>
          )}
          {files.length === 0 && summaries.length > 0 && (
            <div style={S.fList}>
              <button onClick={() => setSavedSummariesOpen((open) => !open)} style={S.fHeadButton}>
                <span>{summaries.length} saved summar{summaries.length === 1 ? "y" : "ies"} available</span>
                <span>{savedSummariesOpen ? "▾" : "▸"}</span>
              </button>
              {savedSummariesOpen && (
                <div style={S.savedSummaryList}>
                  {summaries.map((s, i) => (
                    <div key={s.name + i} style={S.fItem}>
                      <span>📚</span>
                      <span style={S.fName}>{s.name}</span>
                      <span style={S.fSize}>summary</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
          <div style={S.actions}>
            <div />
            <button onClick={() => setStep(1)} disabled={!sourceCount} style={{ ...S.pri, ...(!sourceCount ? S.dis : {}) }}>
              Continue to Outline →
            </button>
          </div>
        </div>
      )}

      {step === 1 && (
        <div style={S.card}>
          <h2 style={S.cardH}>📋 Define Your Outline</h2>
          <p style={S.cardP}>Structure your review. The description guides what each section should emphasize.</p>
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {outline.map((sec, idx) => (
              <div key={sec.id} style={S.secItem}>
                <div style={S.secNum}>{idx + 1}</div>
                <div style={S.secFields}>
                  <input value={sec.title} onChange={(e) => updateSection(sec.id, "title", e.target.value)} placeholder="Section title (e.g., Introduction)" style={S.secInput} />
                  <textarea value={sec.description} onChange={(e) => updateSection(sec.id, "description", e.target.value)} placeholder="What should this section cover? (optional)" style={S.secTA} rows={2} />
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  <button onClick={() => moveSection(idx, -1)} disabled={idx === 0} style={S.mv}>↑</button>
                  <button onClick={() => moveSection(idx, 1)} disabled={idx === outline.length - 1} style={S.mv}>↓</button>
                  <button onClick={() => removeSection(sec.id)} disabled={outline.length <= 1} style={S.rmSec}>×</button>
                </div>
              </div>
            ))}
          </div>
          <button onClick={addSection} style={S.addBtn}>+ Add Section</button>
          <div style={S.actions}>
            <button onClick={() => setStep(0)} style={S.sec}>← Back</button>
            <button onClick={generate} disabled={!canGenerate} style={{ ...S.gen, ...(!canGenerate ? S.dis : {}) }}>✦ Generate Draft</button>
          </div>
        </div>
      )}

      {step === 2 && generating && (
        <div style={S.card}>
          <h2 style={S.cardH}>⚙️ {phase === "extracting" ? "Extracting from Sources" : "Drafting Sections"}</h2>
          <p style={S.cardP}>
            {phase === "extracting"
              ? `Reading PDF text locally, then requesting structured summaries in parallel (${summaries.length}/${files.length} done)...`
              : `Synthesizing ${summaries.length} sources into your review sections...`}
          </p>
          <div style={S.progWrap}>
            <div style={S.progBar}><div style={{ ...S.progFill, width: `${progressPct}%` }} /></div>
            <p style={S.progText}>{progress.section}</p>
            <p style={S.progPct}>{Math.round(progressPct)}%</p>
          </div>
          {summaries.length > 0 && phase === "extracting" && (
            <div style={S.prevList}>
              <p style={S.prevLabel}>Extracted:</p>
              {summaries.map((s, i) => <div key={s.name + i} style={S.prevItem}><span style={S.chk}>✓</span> {s.name}</div>)}
            </div>
          )}
          {draft.length > 0 && phase === "drafting" && (
            <div style={S.prevList}>
              <p style={S.prevLabel}>Drafted:</p>
              {draft.map((s, i) => <div key={s.title + i} style={S.prevItem}><span style={S.chk}>✓</span> {s.title}</div>)}
            </div>
          )}
        </div>
      )}

      {step === 3 && draft.length > 0 && (
        <div style={S.draftWorkspace}>
          <div style={S.sourcePane}>
            <div style={S.paneHead}>
              <div>
                <h2 style={S.cardH}>📚 Source Extractions</h2>
                <p style={S.cardP}>{summaries.length} saved summaries</p>
              </div>
            </div>
            <div style={S.paneScroll}>
              {summaries.map((s, i) => (
                <div key={s.name + i} style={{ ...S.sourceItem, ...(i === 0 ? S.sourceItemFirst : {}) }}>
                  <button onClick={() => setExpandedSummary(expandedSummary === i ? null : i)} style={S.accBtn}>
                    <span style={{ flex: 1, textAlign: "left" }}>
                      {s.name}
                      {s.cacheHit ? " • cached" : ""}
                    </span>
                    <span>{expandedSummary === i ? "▾" : "▸"}</span>
                  </button>
                  {expandedSummary === i && (
                    <div style={S.accBody}>
                      <pre style={S.accPre}>{s.summary}</pre>
                      <button onClick={() => copySummary(i)} style={S.copySmall}>📋 Copy</button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>

          <div style={S.draftPane}>
            <div style={S.paneHead}>
              <div>
                <h2 style={S.cardH}>📝 Your Draft</h2>
                <p style={S.cardP}>{draft.length} sections synthesized from {sourceCount} sources.</p>
              </div>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <button onClick={copyDraft} style={S.copyBtn}>📋 Copy All</button>
              </div>
            </div>
            <div style={S.paneScroll}>
              {draft.map((sec, i) => (
                <div key={sec.title + i} style={S.draftSec}>
                  <h3 style={S.draftH3}><span style={S.draftNum}>{i + 1}</span>{sec.title}</h3>
                  <div style={S.draftBody}>
                    {sec.content.split("\n").map((p, j) => (p.trim() ? <p key={j} style={S.draftP}>{p}</p> : null))}
                  </div>
                </div>
              ))}
            </div>
            <div style={S.draftPaneActions}>
              <button onClick={copyDraft} style={S.pri}>📋 Copy Full Draft</button>
            </div>
          </div>
        </div>
      )}

      <p style={S.footer}>Always verify citations, add your own analysis, and revise thoroughly before submission.</p>
    </div>
  );
}

const S = {
  container: { minHeight: "100vh", background: "#faf9f7", fontFamily: "'Newsreader', Georgia, serif", color: "#1a1a1a", padding: "0 16px 40px" },
  header: { maxWidth: 780, margin: "0 auto", padding: "32px 0 24px" },
  title: { fontSize: 28, fontWeight: 700, margin: 0, letterSpacing: "-0.02em", color: "#0f1b2d" },
  subtitle: { fontSize: 14, color: "#6b7280", margin: "6px 0 20px", fontFamily: "'DM Sans', system-ui, sans-serif" },
  workHeaderActions: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, marginBottom: 16 },
  welcome: { maxWidth: 980, margin: "0 auto", display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))", gap: 18, alignItems: "stretch" },
  welcomeIntro: { background: "#fff", border: "1px solid #e5e7eb", borderRadius: 12, padding: "32px 34px", boxShadow: "0 1px 3px rgba(0,0,0,0.04)", display: "flex", flexDirection: "column", justifyContent: "center", minHeight: 300 },
  welcomeTitle: { fontSize: 34, lineHeight: 1.05, fontWeight: 700, margin: "0 0 10px", color: "#0f1b2d" },
  welcomeText: { fontSize: 15, lineHeight: 1.6, color: "#4b5563", margin: "0 0 24px", fontFamily: "'DM Sans', system-ui, sans-serif" },
  startBtn: { alignSelf: "flex-start", background: "#0f1b2d", color: "#fff", border: "none", borderRadius: 8, padding: "12px 22px", fontSize: 14, fontWeight: 700, cursor: "pointer", fontFamily: "'DM Sans', system-ui, sans-serif" },
  welcomePanel: { background: "#fff", border: "1px solid #e5e7eb", borderRadius: 12, padding: 16, boxShadow: "0 1px 3px rgba(0,0,0,0.04)", minHeight: 300 },
  welcomeRecentList: { display: "flex", flexDirection: "column", gap: 8, maxHeight: 420, overflowY: "auto", paddingRight: 4 },
  welcomeProject: { display: "flex", alignItems: "stretch", minWidth: 0, border: "1px solid #e5e7eb", borderRadius: 8, background: "#fafafa", overflow: "hidden" },
  welcomeProjectOpen: { flex: 1, minWidth: 0, background: "none", border: "none", padding: "12px 12px", cursor: "pointer", textAlign: "left" },
  emptyProjects: { border: "1px dashed #d1d5db", borderRadius: 8, padding: "34px 18px", color: "#9ca3af", textAlign: "center", fontSize: 14, fontFamily: "'DM Sans', system-ui, sans-serif" },
  recentWrap: { background: "#fff", border: "1px solid #e5e7eb", borderRadius: 8, padding: 12, marginBottom: 18, boxShadow: "0 1px 2px rgba(0,0,0,0.03)" },
  recentTop: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, marginBottom: 10 },
  recentLabel: { fontSize: 12, fontWeight: 700, color: "#374151", textTransform: "uppercase", letterSpacing: "0.05em", fontFamily: "'DM Sans', system-ui, sans-serif" },
  saveState: { fontSize: 12, color: "#9ca3af", fontFamily: "'DM Sans', system-ui, sans-serif" },
  recentList: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 8 },
  projectChip: { display: "flex", alignItems: "stretch", minWidth: 0, border: "1px solid #e5e7eb", borderRadius: 8, background: "#fafafa", overflow: "hidden" },
  projectActive: { borderColor: "#0f1b2d", background: "#f8fafc" },
  projectOpen: { flex: 1, minWidth: 0, background: "none", border: "none", padding: "9px 10px", cursor: "pointer", textAlign: "left" },
  projectTitle: { display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 13, fontWeight: 700, color: "#111827", fontFamily: "'DM Sans', system-ui, sans-serif" },
  projectMeta: { display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", marginTop: 2, fontSize: 11, color: "#6b7280", fontFamily: "'DM Sans', system-ui, sans-serif" },
  projectDelete: { width: 28, flexShrink: 0, background: "none", border: "none", borderLeft: "1px solid #e5e7eb", color: "#9ca3af", fontSize: 16, cursor: "pointer" },
  steps: { display: "flex", alignItems: "center" },
  stepRow: { display: "flex", alignItems: "center", gap: 8 },
  stepDot: { width: 28, height: 28, borderRadius: "50%", background: "#e5e7eb", color: "#9ca3af", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 12, fontWeight: 600, fontFamily: "'DM Sans', sans-serif", flexShrink: 0 },
  dotActive: { background: "#0f1b2d", color: "#fff" },
  dotCurrent: { boxShadow: "0 0 0 3px rgba(15,27,45,0.15)" },
  stepLabel: { fontSize: 13, color: "#9ca3af", fontFamily: "'DM Sans', sans-serif", fontWeight: 500 },
  stepButton: { background: "none", border: "none", padding: 0, fontSize: 13, color: "#9ca3af", fontFamily: "'DM Sans', sans-serif", fontWeight: 500, cursor: "pointer" },
  stepButtonDisabled: { cursor: "not-allowed", opacity: 0.55 },
  labelActive: { color: "#0f1b2d", fontWeight: 600 },
  stepLine: { width: 24, height: 2, background: "#e5e7eb", margin: "0 4px" },
  card: { maxWidth: 780, margin: "0 auto", background: "#fff", borderRadius: 12, border: "1px solid #e5e7eb", padding: "28px 32px", boxShadow: "0 1px 3px rgba(0,0,0,0.04)" },
  cardH: { fontSize: 20, fontWeight: 700, margin: "0 0 4px", color: "#0f1b2d" },
  cardP: { fontSize: 14, color: "#6b7280", margin: "0 0 20px", fontFamily: "'DM Sans', sans-serif", lineHeight: 1.5 },
  pubmedForm: { display: "flex", gap: 8, marginBottom: 12 },
  pubmedInput: { flex: 1, minWidth: 0, padding: "10px 12px", border: "1px solid #d1d5db", borderRadius: 8, fontSize: 14, fontFamily: "'DM Sans', system-ui, sans-serif", color: "#1f2937", outline: "none", boxSizing: "border-box" },
  pubmedButton: { background: "#0f1b2d", color: "#fff", border: "none", borderRadius: 8, padding: "10px 18px", fontSize: 14, fontWeight: 600, cursor: "pointer", fontFamily: "'DM Sans', system-ui, sans-serif", flexShrink: 0 },
  pubmedResults: { border: "1px solid #e5e7eb", borderRadius: 8, marginBottom: 16, overflow: "hidden" },
  pubmedResultsHead: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, padding: "9px 12px", background: "#f9fafb", borderBottom: "1px solid #e5e7eb" },
  pubmedStatus: { color: "#166534", fontSize: 13, fontWeight: 600, fontFamily: "'DM Sans', system-ui, sans-serif", lineHeight: 1.5 },
  pubmedAddAll: { background: "#ecfdf5", color: "#166534", border: "1px solid #bbf7d0", borderRadius: 6, padding: "6px 10px", fontSize: 12, fontWeight: 700, cursor: "pointer", fontFamily: "'DM Sans', system-ui, sans-serif" },
  pubmedItem: { display: "flex", alignItems: "flex-start", gap: 12, padding: 12, borderTop: "1px solid #f3f4f6" },
  pubmedItemText: { flex: 1, minWidth: 0 },
  pubmedTitle: { margin: "0 0 4px", fontSize: 15, lineHeight: 1.35, color: "#111827", fontFamily: "'DM Sans', system-ui, sans-serif" },
  pubmedMeta: { margin: "0 0 8px", fontSize: 12, color: "#6b7280", fontFamily: "'DM Sans', system-ui, sans-serif", lineHeight: 1.4 },
  pubmedAbstract: { margin: 0, fontSize: 13, color: "#374151", fontFamily: "'DM Sans', system-ui, sans-serif", lineHeight: 1.5, display: "-webkit-box", WebkitLineClamp: 4, WebkitBoxOrient: "vertical", overflow: "hidden" },
  pubmedLinks: { display: "flex", gap: 10, marginTop: 8 },
  pubmedLink: { fontSize: 12, color: "#2563eb", textDecoration: "none", fontFamily: "'DM Sans', system-ui, sans-serif", fontWeight: 600 },
  pubmedAdd: { background: "#0f1b2d", color: "#fff", border: "none", borderRadius: 6, padding: "7px 12px", fontSize: 12, fontWeight: 700, cursor: "pointer", fontFamily: "'DM Sans', system-ui, sans-serif", flexShrink: 0 },
  drop: { border: "2px dashed #d1d5db", borderRadius: 10, padding: "36px 24px", textAlign: "center", cursor: "pointer", background: "#fafafa", transition: "all 0.2s" },
  dropActive: { borderColor: "#0f1b2d", background: "#f0f4f8" },
  dropMain: { fontSize: 15, fontWeight: 600, color: "#374151", margin: "8px 0 4px", fontFamily: "'DM Sans', sans-serif" },
  dropSub: { fontSize: 13, color: "#9ca3af", margin: 0, fontFamily: "'DM Sans', sans-serif" },
  fList: { marginTop: 16, border: "1px solid #e5e7eb", borderRadius: 8, overflow: "hidden" },
  fHead: { padding: "8px 14px", background: "#f9fafb", borderBottom: "1px solid #e5e7eb", fontSize: 12, fontWeight: 600, color: "#6b7280", textTransform: "uppercase", letterSpacing: "0.05em", fontFamily: "'DM Sans', sans-serif" },
  fHeadButton: { width: "100%", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, padding: "8px 14px", background: "#f9fafb", border: "none", fontSize: 12, fontWeight: 600, color: "#6b7280", textTransform: "uppercase", letterSpacing: "0.05em", fontFamily: "'DM Sans', sans-serif", cursor: "pointer" },
  savedSummaryList: { maxHeight: 220, overflowY: "auto", borderTop: "1px solid #e5e7eb" },
  fItem: { display: "flex", alignItems: "center", gap: 10, padding: "10px 14px", borderBottom: "1px solid #f3f4f6", fontSize: 14, fontFamily: "'DM Sans', sans-serif" },
  fName: { flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontWeight: 500, color: "#1f2937" },
  fSize: { fontSize: 12, color: "#9ca3af", flexShrink: 0 },
  fX: { background: "none", border: "none", color: "#d1d5db", fontSize: 18, cursor: "pointer", padding: "0 4px" },
  actions: { display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 20, gap: 12 },
  pri: { background: "#0f1b2d", color: "#fff", border: "none", borderRadius: 8, padding: "10px 22px", fontSize: 14, fontWeight: 600, cursor: "pointer", fontFamily: "'DM Sans', sans-serif" },
  sec: { background: "none", color: "#6b7280", border: "1px solid #d1d5db", borderRadius: 8, padding: "10px 18px", fontSize: 14, fontWeight: 500, cursor: "pointer", fontFamily: "'DM Sans', sans-serif" },
  gen: { background: "linear-gradient(135deg, #0f1b2d 0%, #1e3a5f 100%)", color: "#fff", border: "none", borderRadius: 8, padding: "12px 28px", fontSize: 15, fontWeight: 700, cursor: "pointer", fontFamily: "'DM Sans', sans-serif" },
  dis: { opacity: 0.4, cursor: "not-allowed" },
  secItem: { display: "flex", gap: 12, alignItems: "flex-start", background: "#fafafa", border: "1px solid #e5e7eb", borderRadius: 8, padding: 14 },
  secNum: { width: 28, height: 28, borderRadius: "50%", background: "#0f1b2d", color: "#fff", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 13, fontWeight: 700, flexShrink: 0, marginTop: 4, fontFamily: "'DM Sans', sans-serif" },
  secFields: { flex: 1, display: "flex", flexDirection: "column", gap: 8 },
  secInput: { width: "100%", padding: "8px 12px", border: "1px solid #d1d5db", borderRadius: 6, fontSize: 15, fontWeight: 600, fontFamily: "'Newsreader', Georgia, serif", color: "#1a1a1a", outline: "none", boxSizing: "border-box" },
  secTA: { width: "100%", padding: "8px 12px", border: "1px solid #e5e7eb", borderRadius: 6, fontSize: 13, fontFamily: "'DM Sans', sans-serif", color: "#4b5563", outline: "none", resize: "vertical", lineHeight: 1.5, boxSizing: "border-box" },
  mv: { background: "none", border: "1px solid #e5e7eb", borderRadius: 4, width: 26, height: 26, cursor: "pointer", fontSize: 12, color: "#6b7280", display: "flex", alignItems: "center", justifyContent: "center" },
  rmSec: { background: "none", border: "1px solid #fecaca", borderRadius: 4, width: 26, height: 26, cursor: "pointer", fontSize: 14, color: "#ef4444", display: "flex", alignItems: "center", justifyContent: "center" },
  addBtn: { background: "none", border: "1px dashed #d1d5db", borderRadius: 8, padding: 10, width: "100%", marginTop: 8, fontSize: 14, fontWeight: 500, color: "#6b7280", cursor: "pointer", fontFamily: "'DM Sans', sans-serif" },
  progWrap: { marginTop: 8 },
  progBar: { height: 6, background: "#e5e7eb", borderRadius: 3, overflow: "hidden" },
  progFill: { height: "100%", background: "linear-gradient(90deg, #0f1b2d, #1e3a5f)", borderRadius: 3, transition: "width 0.5s ease" },
  progText: { fontSize: 14, fontWeight: 500, color: "#374151", marginTop: 12, fontFamily: "'DM Sans', sans-serif" },
  progPct: { fontSize: 13, color: "#9ca3af", margin: "4px 0 0", fontFamily: "'DM Sans', sans-serif" },
  prevList: { marginTop: 20, borderTop: "1px solid #e5e7eb", paddingTop: 16 },
  prevLabel: { fontSize: 12, fontWeight: 600, color: "#6b7280", textTransform: "uppercase", letterSpacing: "0.05em", margin: "0 0 8px", fontFamily: "'DM Sans', sans-serif" },
  prevItem: { fontSize: 14, color: "#1f2937", padding: "6px 0", fontFamily: "'DM Sans', sans-serif" },
  chk: { color: "#10b981", fontWeight: 700, marginRight: 8 },
  accBtn: { width: "100%", background: "none", border: "none", padding: "10px 0", fontSize: 14, fontWeight: 500, cursor: "pointer", display: "flex", alignItems: "center", gap: 8, color: "#374151", fontFamily: "'DM Sans', sans-serif" },
  accBody: { padding: "0 0 14px", position: "relative" },
  accPre: { fontSize: 13, lineHeight: 1.6, color: "#4b5563", whiteSpace: "pre-wrap", wordBreak: "break-word", background: "#f9fafb", borderRadius: 6, padding: 14, margin: 0, fontFamily: "'DM Sans', sans-serif" },
  copySmall: { position: "absolute", top: 8, right: 8, background: "#fff", border: "1px solid #e5e7eb", borderRadius: 4, padding: "4px 8px", fontSize: 11, cursor: "pointer", color: "#6b7280", fontFamily: "'DM Sans', sans-serif" },
  draftWorkspace: { maxWidth: 1180, margin: "0 auto", display: "grid", gridTemplateColumns: "minmax(300px, 0.9fr) minmax(420px, 1.35fr)", gap: 16, alignItems: "stretch" },
  sourcePane: { minHeight: 0, height: "calc(100vh - 240px)", minWidth: 0, background: "#fff", borderRadius: 12, border: "1px solid #e5e7eb", padding: "22px 24px", boxShadow: "0 1px 3px rgba(0,0,0,0.04)", display: "flex", flexDirection: "column" },
  draftPane: { minHeight: 0, height: "calc(100vh - 240px)", minWidth: 0, background: "#fff", borderRadius: 12, border: "1px solid #e5e7eb", padding: "22px 24px", boxShadow: "0 1px 3px rgba(0,0,0,0.04)", display: "flex", flexDirection: "column" },
  paneHead: { display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 12, paddingBottom: 14, borderBottom: "1px solid #e5e7eb", flexShrink: 0 },
  paneScroll: { minHeight: 0, overflowY: "auto", paddingRight: 8, marginRight: -8 },
  sourceItem: { borderTop: "1px solid #e5e7eb" },
  sourceItemFirst: { borderTop: "none" },
  draftPaneActions: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, paddingTop: 14, borderTop: "1px solid #e5e7eb", flexShrink: 0 },
  draftHead: { display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 16 },
  copyBtn: { background: "#f0fdf4", color: "#166534", border: "1px solid #bbf7d0", borderRadius: 8, padding: "8px 16px", fontSize: 13, fontWeight: 600, cursor: "pointer", fontFamily: "'DM Sans', sans-serif" },
  draftSec: { borderTop: "1px solid #e5e7eb", padding: "24px 0" },
  draftH3: { fontSize: 18, fontWeight: 700, margin: "0 0 14px", display: "flex", alignItems: "center", gap: 10, color: "#0f1b2d" },
  draftNum: { width: 24, height: 24, borderRadius: "50%", background: "#e5e7eb", color: "#374151", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 12, fontWeight: 700, flexShrink: 0, fontFamily: "'DM Sans', sans-serif" },
  draftBody: { fontSize: 15, lineHeight: 1.75, color: "#1f2937" },
  draftP: { margin: "0 0 14px", textAlign: "justify" },
  error: { maxWidth: 780, margin: "0 auto 16px", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: 8, padding: "12px 16px", fontSize: 14, color: "#991b1b", display: "flex", alignItems: "center", justifyContent: "space-between", fontFamily: "'DM Sans', sans-serif" },
  errX: { background: "none", border: "none", fontSize: 18, color: "#991b1b", cursor: "pointer" },
  footer: { maxWidth: 780, margin: "20px auto 0", textAlign: "center", fontSize: 13, color: "#9ca3af", fontFamily: "'DM Sans', sans-serif", fontStyle: "italic" },
  toast: { position: "fixed", top: 20, left: "50%", transform: "translateX(-50%)", background: "#0f1b2d", color: "#fff", padding: "10px 20px", borderRadius: 8, fontSize: 14, fontFamily: "'DM Sans', sans-serif", fontWeight: 500, zIndex: 1000, boxShadow: "0 4px 12px rgba(0,0,0,0.15)" },
};
