/* server.js - Backend Logic */
require('dotenv').config();
const express = require('express');
const { MongoClient, ServerApiVersion } = require('mongodb');
const cors = require('cors');
const bodyParser = require('body-parser');
const path = require('path');
const { exec, spawn } = require('child_process');
const fs = require('fs');

const app = express();
app.use(cors());
app.use(bodyParser.json());

// Serve static files from the "public" directory
app.use(express.static(path.join(__dirname, 'public')));

// --- MONGODB CONNECTION (FIXED) ---
const MONGO_URI = process.env.MONGO_URI;

if (!MONGO_URI) {
    console.error("❌ Error: MONGO_URI is not defined in .env file.");
    process.exit(1);
}

const client = new MongoClient(MONGO_URI, {
    serverApi: {
        version: ServerApiVersion.v1,
        strict: true,
        deprecationErrors: true,
    }
});

let db;
async function connectDB() {
    try {
        await client.connect();
        db = client.db(); // Uses the DB name from the URI
        console.log("✅ MongoDB Connected (Native)");
        console.log("Pinged your deployment. You successfully connected to MongoDB!");
    } catch (err) {
        console.error("❌ MongoDB Connection Error:", err.message);
        console.error("⚠️ Server will remain active, but database features will be disabled until connection is restored.");
        console.error("Please check your MONGO_URI and Atlas IP Whitelist.");
    }
}
connectDB();

// Helper to get collections with safety check
const getTeams = () => {
    if (!db) throw new Error("Database not connected. Please check server logs.");
    return db.collection('teams');
};
const getTasks = () => {
    if (!db) throw new Error("Database not connected. Please check server logs.");
    return db.collection('tasks');
};

// --- API ROUTES ---

// 1. Get All Teams Status (For Doctor Dashboard)
app.get('/api/status', async (req, res) => {
    try {
        const teams = await getTeams().find().toArray();
        const dbMap = {};
        teams.forEach(t => dbMap[t.id] = t);
        res.json(dbMap);
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// 2. Update Progress (Called by Citizen/Detective)
app.post('/api/update', async (req, res) => {
    const { teamId, field, data } = req.body;
    try {
        if (field === "startTime") {
            // Check if team already has a start time
            const team = await getTeams().findOne({ id: teamId });
            if (!team || !team.startTime) {
                console.log(`⏱️ Setting StartTime for Team ${teamId}: ${data}`);
                await getTeams().updateOne(
                    { id: teamId },
                    { $set: { id: teamId, startTime: data } },
                    { upsert: true }
                );
            }
        } else {
            console.log(`🔄 Updating ${field} for Team ${teamId}`);
            const update = {};
            update[field] = data;
            await getTeams().updateOne(
                { id: teamId },
                { $set: { id: teamId, ...update } },
                { upsert: true }
            );
        }
        res.json({ success: true });
    } catch (e) {
        console.error(`Update error [${field}]:`, e.message);
        res.status(500).json({ error: e.message });
    }
});

// 3. Get All Tasks (For Citizen/Detective to fetch assignments)
app.get('/api/tasks', async (req, res) => {
    try {
        const tasks = await getTasks().find().toArray();
        const taskMap = {};
        tasks.forEach(t => {
            if (!taskMap[t.teamId]) taskMap[t.teamId] = { easy: {}, medium: {}, hard: {} };
            taskMap[t.teamId][t.level][t.lang] = t.code;
            taskMap[t.teamId][t.level].hint = t.hint;
            taskMap[t.teamId][t.level].puzzleQ = t.puzzleQ;
            taskMap[t.teamId][t.level].puzzleA = t.puzzleA;
        });
        res.json(taskMap);
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// 4. Assign Task (Called by Doctor)
app.post('/api/assign', async (req, res) => {
    const { teamId, level, lang, code, hint, testCases, puzzleQ, puzzleA } = req.body;
    try {
        await getTasks().updateOne(
            { teamId, level, lang },
            { $set: { code, hint, testCases, puzzleQ, puzzleA } },
            { upsert: true }
        );
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// 6. Execute Code (Called by Citizen/Detective)
app.post('/api/execute', async (req, res) => {
    const { teamId, level, code, lang, mode } = req.body; // mode: 'run' or 'submit'

    try {
        // 1. Fetch the Hidden Test Cases
        const task = await getTasks().findOne({ teamId, level, lang });

        // Mode 'submit' REQUIRES test cases. Mode 'run' is optional.
        if (mode === 'submit' && (!task || !task.testCases || task.testCases.length === 0)) {
            return res.json({ error: "Cannot submit: No test cases found. Ask Doctor to assign them." });
        }

        const testCases = (task && task.testCases) ? task.testCases : [{ input: "", output: "" }];

        // 2. Prepare File
        const fileName = lang === 'java' ? 'Main.java' : `temp_${Date.now()}.py`;
        const filePath = path.join(__dirname, fileName);

        // Java requires class name to match file
        let finalCode = code;
        if (lang === 'java' && !code.includes('class Main')) {
            finalCode = "public class Main { " + code + " }";
        }

        await fs.promises.writeFile(filePath, finalCode);

        // 3. Execution Logic
        if (mode === 'run') {
            // "Run" mode: Just run against the FIRST test case (or empty) and return output
            const test = testCases[0];
            const result = await runCode(lang, filePath, test.input);

            // Cleanup and respond
            await fs.promises.unlink(filePath).catch(() => { });
            if (lang === 'java') await fs.promises.unlink(path.join(__dirname, 'Main.class')).catch(() => { });

            if (result.error) return res.json({ success: false, error: result.error });
            return res.json({ success: true, input: test.input, output: result.output.trim() });
        } else {
            // "Submit" mode: Run against ALL Test Cases
            let allPassed = true;
            let failureDetails = null;

            for (const test of testCases) {
                const result = await runCode(lang, filePath, test.input);
                if (result.error || result.output.trim() !== test.output.trim()) {
                    allPassed = false;
                    failureDetails = {
                        input: test.input,
                        expected: test.output,
                        actual: result.error ? "Error: " + result.error : result.output.trim()
                    };
                    break;
                }
            }

            // Cleanup
            await fs.promises.unlink(filePath).catch(() => { });
            if (lang === 'java') await fs.promises.unlink(path.join(__dirname, 'Main.class')).catch(() => { });

            if (allPassed) res.json({ success: true });
            else res.json({ success: false, ...failureDetails });
        }

    } catch (e) {
        res.json({ success: false, error: "Server Error: " + e.message });
    }
});

// Helper: Run Code Process
async function runCode(lang, filePath, input) {
    return new Promise(async (resolve) => {
        let cmd, args;

        if (lang === 'python') {
            // Try 'python3' first, then fallback to 'python'
            const hasPython3 = await checkCommand('python3');
            cmd = hasPython3 ? 'python3' : 'python';
            args = [filePath];
        } else if (lang === 'java') {
            // Single-file source-code execution (Java 11+)
            cmd = 'java'; args = [filePath];
        } else if (lang === 'c' || lang === 'cpp') {
            // For C/CPP, we need to compile and then run. 
            // This is a simplified version; for production, use a more robust sandboxing solution.
            try {
                const exePath = filePath.replace(/\.(c|cpp)$/, '.exe');
                const compileCmd = lang === 'c' ? 'gcc' : 'g++';
                const compileArgs = [filePath, '-o', exePath];

                const compileResult = await runProcess(compileCmd, compileArgs);
                if (compileResult.code !== 0) {
                    return resolve({ output: "", error: "Compilation Error: " + compileResult.stderr });
                }

                const runResult = await runProcess(exePath, [], input);
                // Cleanup executable
                fs.unlink(exePath, () => { });
                return resolve({ output: runResult.stdout, error: runResult.stderr });
            } catch (err) {
                return resolve({ output: "", error: "C/C++ Execution Failed: " + err.message });
            }
        } else {
            return resolve({ output: "", error: `Unsupported Language: ${lang}` });
        }

        const proc = spawn(cmd, args);
        let stdout = "";
        let stderr = "";

        // Set Timeout (3 seconds)
        const timeout = setTimeout(() => {
            proc.kill();
            resolve({ output: stdout, error: "Time Limit Exceeded" });
        }, 3000);

        if (input) {
            proc.stdin.write(input + "\n");
        }
        proc.stdin.end();

        proc.stdout.on('data', (data) => stdout += data.toString());
        proc.stderr.on('data', (data) => stderr += data.toString());

        proc.on('close', (code) => {
            clearTimeout(timeout);
            if (code !== 0) resolve({ output: stdout, error: stderr.trim() || "Runtime Error" });
            else resolve({ output: stdout, error: null });
        });

        proc.on('error', (err) => {
            clearTimeout(timeout);
            resolve({ output: "", error: "Execution Failed: " + err.message });
        });
    });
}

// Helper: Check if a command exists
function checkCommand(cmd) {
    return new Promise((resolve) => {
        const check = spawn(process.platform === 'win32' ? 'where' : 'which', [cmd]);
        check.on('close', (code) => resolve(code === 0));
        check.on('error', () => resolve(false));
    });
}

// Helper: Run a process and return output/code
function runProcess(cmd, args, input = null) {
    return new Promise((resolve) => {
        const proc = spawn(cmd, args);
        let stdout = "";
        let stderr = "";

        if (input) {
            proc.stdin.write(input + "\n");
        }
        proc.stdin.end();

        proc.stdout.on('data', (data) => stdout += data.toString());
        proc.stderr.on('data', (data) => stderr += data.toString());

        proc.on('close', (code) => resolve({ code, stdout, stderr }));
        proc.on('error', (err) => resolve({ code: -1, stdout: "", stderr: err.message }));
    });
}

// 5. Reset All Data (Optional Doctor Feature)
app.post('/api/reset', async (req, res) => {
    try {
        await getTeams().deleteMany({});
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// Start Server
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));