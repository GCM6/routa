/**
 * OpenCode Serve Manager
 *
 * Manages a local `opencode serve` process for OpenCode v1.14+.
 *
 * Starting from v1.14, `opencode acp` no longer runs as a stdio JSON-RPC process.
 * It became a client that connects to a running `opencode serve` HTTP server.
 * This manager auto-starts `opencode serve` on a random port and exposes the URL
 * for use by the OpencodeSdkAdapter.
 *
 * Usage:
 *   const manager = getOpencodeServeManager();
 *   const url = await manager.ensureRunning();
 *   // Then create an OpencodeSdkAdapter with `url`
 */

import { getServerBridge } from "@/core/platform";
import { needsShell } from "@/core/acp/utils";

const SERVE_READY_TIMEOUT_MS = 30_000;
const SERVE_POLL_INTERVAL_MS = 200;
const HEALTH_CHECK_PATH = "/api/app";

/**
 * Manages the lifecycle of a local `opencode serve` process.
 * Exposes the server URL once ready.
 */
export class OpencodeServeManager {
    private serverUrl: string | null = null;
    private startPromise: Promise<string> | null = null;
    private pid: number | null = null;

    /**
     * Ensure the opencode serve process is running.
     * Returns the server URL (e.g. "http://127.0.0.1:PORT").
     * Idempotent — safe to call multiple times concurrently.
     */
    async ensureRunning(cwd?: string): Promise<string> {
        // If we already have a URL and the process is alive, return immediately
        if (this.serverUrl && this.pid && this.isProcessAlive(this.pid)) {
            return this.serverUrl;
        }

        // If a start is already in progress, wait for it
        if (this.startPromise) {
            return this.startPromise;
        }

        this.startPromise = this.startServeProcess(cwd).finally(() => {
            this.startPromise = null;
        });

        return this.startPromise;
    }

    /**
     * Kill the managed opencode serve process (for cleanup).
     */
    shutdown(): void {
        if (this.pid) {
            try {
                process.kill(this.pid, "SIGTERM");
                setTimeout(() => {
                    try {
                        if (this.pid && this.isProcessAlive(this.pid)) {
                            process.kill(this.pid, "SIGKILL");
                        }
                    } catch {
                        // Already dead
                    }
                }, 3000);
            } catch {
                // Already dead
            }
            this.pid = null;
            this.serverUrl = null;
        }
    }

    get url(): string | null {
        return this.serverUrl;
    }

    // ─── Private ────────────────────────────────────────────────────────────

    private async startServeProcess(cwd?: string): Promise<string> {
        const port = await this.findFreePort();
        const url = `http://127.0.0.1:${port}`;

        console.log(`[OpencodeServeManager] Starting opencode serve on ${url}`);

        const bridge = getServerBridge();
        if (!bridge.process.isAvailable()) {
            throw new Error("Process spawning is not available; cannot start opencode serve");
        }

        const command = "opencode";
        const args = ["serve", "--port", String(port), "--hostname", "127.0.0.1"];
        if (cwd) {
            args.push("--cwd", cwd);
        }

        const proc = bridge.process.spawn(command, args, {
            stdio: ["ignore", "pipe", "pipe"],
            cwd: cwd ?? process.cwd(),
            env: Object.fromEntries(
                Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)
            ),
            detached: false,
            shell: needsShell(command),
        });

        if (!proc) {
            throw new Error("Failed to spawn opencode serve process");
        }

        // Pipe stderr so we can see errors in our log
        proc.stderr?.on("data", (chunk: Buffer) => {
            const text = chunk.toString("utf-8").trim();
            if (text) {
                console.log(`[OpencodeServeManager:stderr] ${text}`);
            }
        });

        proc.stdout?.on("data", (chunk: Buffer) => {
            const text = chunk.toString("utf-8").trim();
            if (text) {
                console.log(`[OpencodeServeManager:stdout] ${text}`);
            }
        });

        proc.on("exit", (code, signal) => {
            console.log(`[OpencodeServeManager] Process exited: code=${code}, signal=${signal}`);
            if (this.serverUrl === url) {
                this.serverUrl = null;
                this.pid = null;
            }
        });

        // Wait for pid to be assigned
        if (proc.ready) {
            await proc.ready;
        }

        if (!proc.pid) {
            throw new Error("opencode serve process failed to start (no pid)");
        }

        this.pid = proc.pid;
        console.log(`[OpencodeServeManager] Process started, pid=${proc.pid}`);

        // Poll until the HTTP server is ready
        await this.waitForReady(url);

        this.serverUrl = url;
        console.log(`[OpencodeServeManager] Server is ready at ${url}`);
        return url;
    }

    /**
     * Poll the health check endpoint until it responds or we time out.
     */
    private async waitForReady(url: string): Promise<void> {
        const deadline = Date.now() + SERVE_READY_TIMEOUT_MS;
        const healthUrl = `${url}${HEALTH_CHECK_PATH}`;

        while (Date.now() < deadline) {
            try {
                const res = await fetch(healthUrl, {
                    signal: AbortSignal.timeout(2000),
                });
                if (res.status < 500) {
                    return; // Server is up (even 404 means it's running)
                }
            } catch {
                // Not ready yet, keep polling
            }

            await new Promise((resolve) => setTimeout(resolve, SERVE_POLL_INTERVAL_MS));
        }

        throw new Error(`opencode serve did not become ready within ${SERVE_READY_TIMEOUT_MS / 1000}s`);
    }

    /**
     * Find a free TCP port on 127.0.0.1.
     */
    private findFreePort(): Promise<number> {
        return new Promise((resolve, reject) => {
            const net = require("net") as typeof import("net");
            const server = net.createServer();
            server.unref();
            server.on("error", reject);
            server.listen(0, "127.0.0.1", () => {
                const addr = server.address();
                server.close(() => {
                    if (addr && typeof addr === "object" && "port" in addr) {
                        resolve(addr.port);
                    } else {
                        reject(new Error("Failed to get port from server address"));
                    }
                });
            });
        });
    }

    /**
     * Check if a process with the given PID is still running.
     */
    private isProcessAlive(pid: number): boolean {
        try {
            process.kill(pid, 0);
            return true;
        } catch {
            return false;
        }
    }
}

// ─── Singleton ───────────────────────────────────────────────────────────────

let singleton: OpencodeServeManager | undefined;

/**
 * Get the singleton OpencodeServeManager instance.
 */
export function getOpencodeServeManager(): OpencodeServeManager {
    if (!singleton) {
        singleton = new OpencodeServeManager();
    }
    return singleton;
}
