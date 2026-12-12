// GitHub REST con token (capa 1): repos, issues, PRs, commits y push de
// archivos vía Contents API. Token en bóveda (github_token) o entorno.
import { resolveSecret, type Vault } from "../security/vault.ts";
import { registerSecretValue } from "../security/redact.ts";
import type { FetchFn } from "../web.ts";

export class GitHubClient {
  constructor(
    private fetchFn: FetchFn = fetch,
    private base = process.env.AGENT_GITHUB_API_URL ?? "https://api.github.com",
    private vault?: Vault,
  ) {}

  private async call(path: string, init: RequestInit = {}): Promise<any> {
    const token = await resolveSecret("github_token", "AGENT_GITHUB_TOKEN", this.vault);
    if (!token) throw new Error("Falta token de GitHub (bóveda github_token o AGENT_GITHUB_TOKEN)");
    registerSecretValue(token);
    const res = await this.fetchFn(`${this.base}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        ...(init.headers ?? {}),
      },
    });
    if (!res.ok) throw new Error(`GitHub ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return res.status === 204 ? {} : res.json();
  }

  async listRepos(limit = 20): Promise<string> {
    const repos = await this.call(`/user/repos?per_page=${limit}&sort=updated`);
    return repos.length
      ? repos.map((r: any) => `${r.full_name} (${r.private ? "privado" : "público"}) — ${r.description ?? ""}`).join("\n")
      : "(sin repos)";
  }
  async listIssues(repo: string, limit = 20): Promise<string> {
    const issues = await this.call(`/repos/${repo}/issues?per_page=${limit}&state=open`);
    return issues.length
      ? issues.map((i: any) => `#${i.number} ${i.pull_request ? "[PR] " : ""}${i.title} (${i.user?.login ?? ""})`).join("\n")
      : "(sin issues abiertos)";
  }
  async listPulls(repo: string, limit = 20): Promise<string> {
    const pulls = await this.call(`/repos/${repo}/pulls?per_page=${limit}&state=open`);
    return pulls.length
      ? pulls.map((p: any) => `#${p.number} ${p.title} (${p.head?.ref} → ${p.base?.ref})`).join("\n")
      : "(sin PRs abiertos)";
  }
  async listCommits(repo: string, limit = 10): Promise<string> {
    const commits = await this.call(`/repos/${repo}/commits?per_page=${limit}`);
    return commits
      .map((c: any) => `${c.sha.slice(0, 7)} ${c.commit.message.split("\n")[0]}`)
      .join("\n");
  }
  async readFile(repo: string, path: string): Promise<string> {
    const data = await this.call(`/repos/${repo}/contents/${path}`);
    return Buffer.from(data.content ?? "", "base64").toString("utf8");
  }
  // Push de un archivo (crea o actualiza) vía Contents API.
  async pushFile(repo: string, path: string, content: string, message: string): Promise<string> {
    const existing = await this.call(`/repos/${repo}/contents/${path}`).catch(() => null);
    const data = await this.call(`/repos/${repo}/contents/${path}`, {
      method: "PUT",
      body: JSON.stringify({
        message,
        content: Buffer.from(content, "utf8").toString("base64"),
        ...(existing?.sha ? { sha: existing.sha } : {}),
      }),
    });
    return `Push a ${repo}/${path}: commit ${data.commit?.sha?.slice(0, 7) ?? "(sin sha)"}`;
  }
  async createIssue(repo: string, title: string, body: string): Promise<string> {
    const data = await this.call(`/repos/${repo}/issues`, {
      method: "POST",
      body: JSON.stringify({ title, body }),
    });
    return `Issue #${data.number} creado en ${repo}: ${data.html_url ?? ""}`;
  }
}
