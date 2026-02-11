/* server.js - Backend Logic */
const express = require('express');
const mongoose = require('mongoose');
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
// Note: Removed useNewUrlParser and useUnifiedTopology options as they are defaults in Mongoose 6+
const MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/glitch_mafia';
mongoose.connect(MONGO_URI)
    .then(() => console.log("✅ MongoDB Connected"))
    .catch(err => console.error("❌ MongoDB Connection Error:", err));

// --- SCHEMAS ---
const TeamSchema = new mongoose.Schema({
    id: String, // "1", "2", "3"...
    startTime: String,
    easy: { solvedTime: String, keyUsed: Boolean },
    medium: { solvedTime: String, keyUsed: Boolean },
    hard: { solvedTime: String, keyUsed: Boolean }
});

const TaskSchema = new mongoose.Schema({
    teamId: String,
    level: String, // "easy", "medium", "hard"
    lang: String,  // "c", "cpp", "python", "java"
    code: String,
    hint: String,
    testCases: [{ input: String, output: String }],
    puzzleQ: String,
    puzzleA: String
});

const Team = mongoose.model('Team', TeamSchema);
const Task = mongoose.model('Task', TaskSchema);

// --- API ROUTES ---

// 1. Get All Teams Status (For Doctor Dashboard)
app.get('/api/status', async (req, res) => {
    try {
        const teams = await Team.find();
        const dbMap = {};
        teams.forEach(t => dbMap[t.id] = t);
        res.json(dbMap);
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// 2. Update Progress (Called by Citizen/Detective)
app.post('/api/update', async (req, res) => {
    const { teamId, field, data } = req.body;
    // Field is typically "easy", "medium", "hard", or "startTime"

    try {
        let team = await Team.findOne({ id: teamId });
        if (!team) team = new Team({ id: teamId });

        if (field === "startTime") {
            // Only set start time if not already set
            if (!team.startTime) team.startTime = data;
        } else {
            // Updating a level object (e.g., team.easy = { solvedTime: "...", keyUsed: false })
            team[field] = data;
        }

        await team.save();
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// 3. Get All Tasks (For Citizen/Detective to fetch assignments)
app.get('/api/tasks', async (req, res) => {
    try {
        const tasks = await Task.find();
        const taskMap = {};
        // Structure: { "1": { "easy": { "c": "code...", "hint": "hint..." } } }
        tasks.forEach(t => {
            if (!taskMap[t.teamId]) taskMap[t.teamId] = {};
            if (!taskMap[t.teamId][t.level]) taskMap[t.teamId][t.level] = {};

            taskMap[t.teamId][t.level][t.lang] = t.code;
            // Store hint on the level object generically, or per lang if needed.
            // Here we just overwrite/ensure hint is available on the level object.
            taskMap[t.teamId][t.level]['hint'] = t.hint;
        });
        res.json(taskMap);
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// 4. Assign Task (Called by Doctor)
app.post('/api/assign', async (req, res) => {
    const { teamId, level, lang, code, hint, testCases, puzzleQ, puzzleA } = req.body;
    try {
        await Task.findOneAndUpdate(
            { teamId, level, lang },
            { code, hint, testCases, puzzleQ, puzzleA },
            { upsert: true, new: true }
        );
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// 6. Execute Code (Called by Detective)
app.post('/api/execute', async (req, res) => {
    const { teamId, level, code, lang } = req.body;

    try {
        // 1. Fetch the Hidden Test Cases
        const task = await Task.findOne({ teamId, level, lang });
        if (!task || !task.testCases || task.testCases.length === 0) {
            return res.json({ error: "No test cases found for this level." });
        }

        // 2. Prepare File
        const fileName = lang === 'java' ? 'Main.java' : `temp_${Date.now()}.py`;
        const filePath = path.join(__dirname, fileName);

        // Java requires class name to match file
        let finalCode = code;
        if (lang === 'java' && !code.includes('class Main')) {
            finalCode = "public class Main { " + code + " }";
        }

        await fs.promises.writeFile(filePath, finalCode);

        // 3. Run against ALL Test Cases
        let allPassed = true;
        let failureDetails = null;

        for (const test of task.testCases) {
            const result = await runCode(lang, filePath, test.input);
            console.log(`Test: Input='${test.input}', Exp='${test.output}', Got='${result.output.trim()}'`);

            if (result.error) {
                allPassed = false;
                failureDetails = { input: test.input, expected: test.output, actual: "Error: " + result.error };
                break;
            }

            if (result.output.trim() !== test.output.trim()) {
                allPassed = false;
                failureDetails = { input: test.input, expected: test.output, actual: result.output.trim() };
                break;
            }
        }

        // Cleanup
        await fs.promises.unlink(filePath).catch(() => { });
        if (lang === 'java') await fs.promises.unlink(path.join(__dirname, 'Main.class')).catch(() => { });

        if (allPassed) res.json({ success: true });
        else res.json({ success: false, ...failureDetails });

    } catch (e) {
        res.json({ success: false, error: "Server Error: " + e.message });
    }
});

// Helper: Run Code Process
function runCode(lang, filePath, input) {
    return new Promise((resolve) => {
        let cmd, args;
        if (lang === 'python') {
            cmd = 'python'; args = [filePath];
        } else if (lang === 'java') {
            // Single-file source-code execution (Java 11+)
            cmd = 'java'; args = [filePath];
        } else {
            return resolve({ output: "", error: "Unsupported Language" });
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
            proc.stdin.end();
        }

        proc.stdout.on('data', (data) => stdout += data.toString());
        proc.stderr.on('data', (data) => stderr += data.toString());

        proc.on('close', (code) => {
            clearTimeout(timeout);
            if (code !== 0) resolve({ output: stdout, error: stderr || "Runtime Error" });
            else resolve({ output: stdout, error: null });
        });

        proc.on('error', (err) => {
            clearTimeout(timeout);
            resolve({ output: "", error: "Execution Failed: " + err.message });
        });
    });
}

// 5. Reset All Data (Optional Doctor Feature)
app.post('/api/reset', async (req, res) => {
    try {
        await Team.deleteMany({});
        // Optional: Delete tasks too? Usually tasks stay, only progress resets.
        // await Task.deleteMany({}); 
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// Start Server
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));