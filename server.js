const express = require("express");
const { exec } = require("child_process");
const fs = require("fs");
const path = require("path");
const app = express();
app.use(express.json({ limit: "50mb" }));

const OUTPUT_DIR = path.join(__dirname, "output");
const TEMP_DIR = path.join(__dirname, "temp");
if (!fs.existsSync(OUTPUT_DIR)) fs.mkdirSync(OUTPUT_DIR, { recursive: true });
if (!fs.existsSync(TEMP_DIR)) fs.mkdirSync(TEMP_DIR, { recursive: true });
app.use("/output", express.static(OUTPUT_DIR));

app.post("/assemble", async (req, res) => {
  const { clips, narrationUrl, musicUrl, srt, duration, resolution, storage } = req.body;
  const jobId = `job_${Date.now()}`;
  const tempDir = path.join(TEMP_DIR, jobId);
  fs.mkdirSync(tempDir, { recursive: true });

  try {
    console.log(`[${jobId}] Downloading assets...`);
    const clipPaths = [];
    for (let i = 0; i < clips.length; i++) {
      const clipPath = path.join(tempDir, `clip_${i}.mp4`);
      await downloadFile(clips[i], clipPath);
      clipPaths.push(clipPath);
    }

    const narrationPath = path.join(tempDir, "narration.mp3");
    await downloadFile(narrationUrl, narrationPath);

    let musicPath = null;
    if (musicUrl) {
      musicPath = path.join(tempDir, "music.mp3");
      await downloadFile(musicUrl, musicPath);
    }

    const srtPath = path.join(tempDir, "subtitles.srt");
    fs.writeFileSync(srtPath, srt, "utf-8");

    const narrationDuration = await getMediaDuration(narrationPath);
    const targetDuration = narrationDuration || duration;
    console.log(`[${jobId}] Target duration: ${targetDuration}s`);

    const resizedPaths = [];
    for (let i = 0; i < clipPaths.length; i++) {
      const resizedPath = path.join(tempDir, `resized_${i}.mp4`);
      await runFFmpeg(
        `-i "${clipPaths[i]}" -vf "scale=${resolution.width}:${resolution.height}:force_original_aspect_ratio=increase,crop=${resolution.width}:${resolution.height},setsar=1" -c:v libx264 -preset fast -an -y "${resizedPath}"`
      );
      resizedPaths.push(resizedPath);
    }

    const segmentDuration = targetDuration / Math.max(resizedPaths.length, 1);
    const trimmedPaths = [];
    for (let i = 0; i < resizedPaths.length; i++) {
      const trimmedPath = path.join(tempDir, `trimmed_${i}.mp4`);
      await runFFmpeg(
        `-i "${resizedPaths[i]}" -t ${segmentDuration} -c:v libx264 -preset fast -an -y "${trimmedPath}"`
      );
      trimmedPaths.push(trimmedPath);
    }

    const concatFile = path.join(tempDir, "concat.txt");
    fs.writeFileSync(concatFile, trimmedPaths.map((p) => `file '${p}'`).join("\n"));

    const concatenatedPath = path.join(tempDir, "concatenated.mp4");
    await runFFmpeg(
      `-f concat -safe 0 -i "${concatFile}" -c:v libx264 -preset fast -y "${concatenatedPath}"`
    );

    let audioPath = narrationPath;
    if (musicPath) {
      audioPath = path.join(tempDir, "mixed_audio.mp3");
      await runFFmpeg(
        `-i "${narrationPath}" -i "${musicPath}" -filter_complex "[1:a]volume=0.15[music];[0:a][music]amix=inputs=2:duration=first:dropout_transition=2[out]" -map "[out]" -y "${audioPath}"`
      );
    }

    const outputPath = path.join(OUTPUT_DIR, `${jobId}.mp4`);
    const subtitleStyle = "FontName=Montserrat,FontSize=22,PrimaryColour=&H00FFFFFF,Bold=1,Outline=2,OutlineColour=&H00000000,Shadow=0,Alignment=2,MarginV=180";
    await runFFmpeg(
      `-i "${concatenatedPath}" -i "${audioPath}" -vf "subtitles='${srtPath.replace(/'/g, "\\'")}':force_style='${subtitleStyle}'" -c:v libx264 -preset fast -c:a aac -b:a 192k -shortest -y "${outputPath}"`
    );

    console.log(`[${jobId}] Video assembled!`);

    // === UPLOAD DIRECT VERS SUPABASE STORAGE ===
    if (storage && storage.supabaseUrl && storage.supabaseKey) {
      console.log(`[${jobId}] Uploading to Supabase Storage...`);
      const videoBuffer = fs.readFileSync(outputPath);
      
      const uploadUrl = `${storage.supabaseUrl}/storage/v1/object/${storage.bucket}/${storage.fileName}`;
      const uploadRes = await fetch(uploadUrl, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${storage.supabaseKey}`,
          "Content-Type": "video/mp4",
        },
        body: videoBuffer,
      });

      if (!uploadRes.ok) {
        const errText = await uploadRes.text();
        throw new Error(`Storage upload failed: ${uploadRes.status} - ${errText}`);
      }

      console.log(`[${jobId}] Uploaded to storage as ${storage.fileName}`);
      
      // Cleanup
      fs.rmSync(tempDir, { recursive: true, force: true });
      fs.unlinkSync(outputPath);

      return res.json({ success: true, fileName: storage.fileName });
    }

    // Fallback: retourne l'URL locale (ancien comportement)
    fs.rmSync(tempDir, { recursive: true, force: true });
    const serverUrl = `http://${req.headers.host}`;
    res.json({ videoUrl: `${serverUrl}/output/${jobId}.mp4` });

  } catch (err) {
    console.error(`[${jobId}] Error:`, err);
    fs.rmSync(tempDir, { recursive: true, force: true });
    res.status(500).json({ error: err.message || "Assembly failed" });
  }
});

app.get("/health", (req, res) => {
  res.json({ status: "ok", timestamp: Date.now() });
});

function downloadFile(url, dest) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(dest);
    const mod = url.startsWith("https") ? require("https") : require("http");
    mod.get(url, { headers: { "User-Agent": "FFmpeg-Server/1.0" } }, (response) => {
      if (response.statusCode === 301 || response.statusCode === 302) {
        file.close();
        fs.unlinkSync(dest);
        return downloadFile(response.headers.location, dest).then(resolve).catch(reject);
      }
      if (response.statusCode !== 200) {
        file.close();
        fs.unlinkSync(dest);
        return reject(new Error(`Download failed: ${response.statusCode} for ${url}`));
      }
      response.pipe(file);
      file.on("finish", () => { file.close(); resolve(); });
      file.on("error", (err) => { fs.unlinkSync(dest); reject(err); });
    }).on("error", (err) => { fs.unlinkSync(dest); reject(err); });
  });
}

function getMediaDuration(filePath) {
  return new Promise((resolve) => {
    exec(
      `ffprobe -v error -show_entries format=duration -of csv=p=0 "${filePath}"`,
      (err, stdout) => {
        if (err) return resolve(null);
        resolve(parseFloat(stdout.trim()) || null);
      }
    );
  });
}

function runFFmpeg(args) {
  return new Promise((resolve, reject) => {
    console.log(`FFmpeg: ${args}`);
    exec(`ffmpeg ${args}`, { maxBuffer: 50 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        console.error("FFmpeg stderr:", stderr);
        return reject(new Error(stderr || err.message));
      }
      resolve(stdout);
    });
  });
}

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`FFmpeg server running on port ${PORT}`));

