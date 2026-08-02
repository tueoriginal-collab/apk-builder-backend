const express = require('express');
const cors = require('cors');
const multer = require('multer');
const { exec } = require('child_process');
const path = require('path');
const fs = require('fs');
const { v4: uuidv4 } = require('uuid');
const util = require('util');
require('dotenv').config();

const execPromise = util.promisify(exec);
const app = express();
const PORT = process.env.PORT || 3001;
const MAX_FILE_SIZE = 500 * 1024 * 1024; // 500MB

// CORS configuration
const CORS_ORIGIN = process.env.CORS_ORIGIN || '*';
app.use(cors({ origin: CORS_ORIGIN }));
app.use(express.json({ limit: '50mb' }));

// Ensure directories exist
const UPLOADS_DIR = path.join(__dirname, 'uploads');
const BUILDS_DIR = path.join(__dirname, 'builds');
[UPLOADS_DIR, BUILDS_DIR].forEach(dir => {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
});

// Multer configuration
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const buildId = req.params.buildId;
    const dir = path.join(UPLOADS_DIR, buildId);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    // Sanitize filename
    const sanitized = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    cb(null, `${Date.now()}_${sanitized}`);
  }
});

const upload = multer({ 
  storage,
  limits: { fileSize: MAX_FILE_SIZE }
});

// Middleware to validate buildId
const validateBuildId = (req, res, next) => {
  const { buildId } = req.params;
  if (!buildId || !/^[a-zA-Z0-9-]+$/.test(buildId)) {
    return res.status(400).json({ error: 'Build ID inválido' });
  }
  next();
};

// Health check
app.get('/api/health', (req, res) => {
  res.json({ 
    status: 'ok', 
    timestamp: new Date().toISOString(),
    version: '1.0.0'
  });
});

// Create new build session
app.post('/api/build', (req, res) => {
  const buildId = uuidv4();
  const buildDir = path.join(UPLOADS_DIR, buildId);
  fs.mkdirSync(buildDir, { recursive: true });
  
  res.json({ 
    buildId, 
    status: 'created',
    message: 'Sessão de build criada. Faça upload dos arquivos.'
  });
});

// Upload logo
app.post('/api/build/:buildId/logo', validateBuildId, upload.single('logo'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'Nenhum arquivo enviado' });
  }
  
  const validTypes = ['image/png', 'image/jpeg', 'image/jpg', 'image/webp'];
  if (!validTypes.includes(req.file.mimetype)) {
    fs.unlinkSync(req.file.path);
    return res.status(400).json({ error: 'Formato inválido. Use PNG, JPG ou WEBP' });
  }
  
  res.json({ 
    success: true, 
    file: req.file.filename,
    originalName: req.file.originalname
  });
});

// Upload extra files
app.post('/api/build/:buildId/files', validateBuildId, upload.array('files', 100), (req, res) => {
  if (!req.files || req.files.length === 0) {
    return res.status(400).json({ error: 'Nenhum arquivo enviado' });
  }
  
  res.json({ 
    success: true, 
    count: req.files.length,
    files: req.files.map(f => ({ name: f.originalname, size: f.size }))
  });
});

// Execute build
app.post('/api/build/:buildId/execute', validateBuildId, async (req, res) => {
  const { buildId } = req.params;
  const { appName, packageName } = req.body;
  
  if (!appName || !packageName) {
    return res.status(400).json({ error: 'Nome do app e package name são obrigatórios' });
  }
  
  const buildWorkDir = path.join(BUILDS_DIR, buildId);
  const uploadDir = path.join(UPLOADS_DIR, buildId);
  
  if (!fs.existsSync(uploadDir)) {
    return res.status(404).json({ error: 'Sessão de build não encontrada' });
  }
  
  // Check if logo exists
  const files = fs.readdirSync(uploadDir);
  const logoFile = files.find(f => f.includes('_logo.') || f.match(/\.(png|jpg|jpeg|webp)$/i));
  
  if (!logoFile) {
    return res.status(400).json({ error: 'Logo não encontrado. Faça upload do logo primeiro.' });
  }
  
  try {
    console.log(`[${buildId}] Iniciando build: ${appName} (${packageName})`);
    
    // Create build directory
    fs.mkdirSync(buildWorkDir, { recursive: true });
    
    // Create Cordova project
    const safeAppName = appName.replace(/[^a-zA-Z0-9\s_-]/g, '').trim();
    const safePackage = packageName.toLowerCase().replace(/[^a-z0-9.]/g, '');
    
    console.log(`[${buildId}] Criando projeto Cordova...`);
    await execPromise(
      `cordova create "${buildWorkDir}" "${safePackage}" "${safeAppName}"`,
      { timeout: 60000 }
    );
    
    // Setup icon
    console.log(`[${buildId}] Configurando ícone...`);
    const logoPath = path.join(uploadDir, logoFile);
    const resDir = path.join(buildWorkDir, 'res');
    fs.mkdirSync(resDir, { recursive: true });
    fs.copyFileSync(logoPath, path.join(resDir, 'icon.png'));
    
    // Create config.xml icon entries if needed
    // Cordova auto-detects res/icon.png
    
    // Copy extra files to www/extras
    const extraFiles = files.filter(f => f !== logoFile);
    if (extraFiles.length > 0) {
      console.log(`[${buildId}] Copiando ${extraFiles.length} arquivo(s) extra(s)...`);
      const extrasDir = path.join(buildWorkDir, 'www', 'extras');
      fs.mkdirSync(extrasDir, { recursive: true });
      
      for (const file of extraFiles) {
        const src = path.join(uploadDir, file);
        // Remove timestamp prefix for cleaner names inside APK
        const cleanName = file.replace(/^\d+_/, '');
        const dest = path.join(extrasDir, cleanName);
        fs.copyFileSync(src, dest);
      }
      
      // Create index.html that lists files or serves as launcher
      const extrasIndex = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${safeAppName}</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { 
      font-family: -apple-system, system-ui, sans-serif; 
      background: #0f172a; 
      color: #f1f5f9;
      padding: 20px;
      min-height: 100vh;
    }
    .header { text-align: center; padding: 40px 20px; }
    .header h1 { font-size: 1.8rem; margin-bottom: 10px; }
    .header p { color: #94a3b8; }
    .files { max-width: 600px; margin: 0 auto; }
    .file-card {
      background: #1e293b;
      border-radius: 12px;
      padding: 16px 20px;
      margin-bottom: 12px;
      display: flex;
      align-items: center;
      gap: 12px;
      border: 1px solid #334155;
    }
    .file-card a {
      color: #818cf8;
      text-decoration: none;
      font-weight: 500;
      word-break: break-all;
    }
    .file-card a:hover { text-decoration: underline; }
    .empty { text-align: center; color: #94a3b8; padding: 60px 20px; }
  </style>
</head>
<body>
  <div class="header">
    <h1>${safeAppName}</h1>
    <p>Arquivos disponíveis no aplicativo</p>
  </div>
  <div class="files" id="files"></div>
  <script>
    const files = ${JSON.stringify(extraFiles.map(f => f.replace(/^\d+_/, '')))};
    const container = document.getElementById('files');
    if (files.length === 0) {
      container.innerHTML = '<div class="empty">Nenhum arquivo adicional</div>';
    } else {
      files.forEach(file => {
        const div = document.createElement('div');
        div.className = 'file-card';
        div.innerHTML = '<span>📄</span><a href="extras/' + file + '" download>' + file + '</a>';
        container.appendChild(div);
      });
    }
  </script>
</body>
</html>`;
      fs.writeFileSync(path.join(buildWorkDir, 'www', 'index.html'), extrasIndex);
    }
    
    // Add Android platform
    console.log(`[${buildId}] Adicionando plataforma Android...`);
    await execPromise(
      `cd "${buildWorkDir}" && cordova platform add android`,
      { timeout: 300000 }
    );
    
    // Build APK
    console.log(`[${buildId}] Compilando APK...`);
    await execPromise(
      `cd "${buildWorkDir}" && cordova build android --release`,
      { timeout: 600000 }
    );
    
    // Find generated APK
    const apkBaseDir = path.join(buildWorkDir, 'platforms', 'android', 'app', 'build', 'outputs', 'apk', 'release');
    
    if (!fs.existsSync(apkBaseDir)) {
      throw new Error('Diretório de saída do APK não encontrado');
    }
    
    const apks = fs.readdirSync(apkBaseDir).filter(f => f.endsWith('.apk'));
    
    if (apks.length === 0) {
      throw new Error('Nenhum APK foi gerado');
    }
    
    const generatedApk = apks[0];
    const apkSource = path.join(apkBaseDir, generatedApk);
    const apkDest = path.join(BUILDS_DIR, `${buildId}.apk`);
    
    fs.copyFileSync(apkSource, apkDest);
    
    // Cleanup build workdir to save space
    try {
      await execPromise(`rm -rf "${buildWorkDir}" "${uploadDir}"`);
    } catch (e) {
      console.warn(`[${buildId}] Erro ao limpar:`, e.message);
    }
    
    console.log(`[${buildId}] Build concluído: ${buildId}.apk`);
    
    res.json({
      success: true,
      buildId,
      downloadUrl: `/api/download/${buildId}.apk`,
      fileName: `${safeAppName.replace(/\s+/g, '_')}.apk`,
      message: 'APK gerado com sucesso!'
    });
    
  } catch (error) {
    console.error(`[${buildId}] ERRO:`, error.message);
    
    // Cleanup on error
    try {
      await execPromise(`rm -rf "${buildWorkDir}" "${uploadDir}"`);
    } catch (e) {}
    
    res.status(500).json({ 
      error: 'Erro ao compilar APK: ' + error.message,
      details: error.stderr || error.stdout || null
    });
  }
});

// Download APK
app.get('/api/download/:filename', (req, res) => {
  const filename = req.params.filename;
  
  // Security: only allow .apk files with UUID pattern
  if (!filename.match(/^[a-f0-9-]+\.apk$/i)) {
    return res.status(403).json({ error: 'Acesso negado' });
  }
  
  const filePath = path.join(BUILDS_DIR, filename);
  
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'APK não encontrado' });
  }
  
  // Set download filename
  const displayName = filename.replace('.apk', '_release.apk');
  res.setHeader('Content-Disposition', `attachment; filename="${displayName}"`);
  res.setHeader('Content-Type', 'application/vnd.android.package-archive');
  
  const fileStream = fs.createReadStream(filePath);
  fileStream.pipe(res);
  
  // Optional: delete after download (commented for safety)
  // fileStream.on('close', () => { fs.unlinkSync(filePath); });
});

// Cleanup old builds (runs every hour)
const cleanupOldBuilds = () => {
  const MAX_AGE_HOURS = 24;
  const now = Date.now();
  
  [UPLOADS_DIR, BUILDS_DIR].forEach(dir => {
    if (!fs.existsSync(dir)) return;
    
    fs.readdirSync(dir).forEach(file => {
      const filePath = path.join(dir, file);
      try {
        const stats = fs.statSync(filePath);
        const ageHours = (now - stats.mtime.getTime()) / (1000 * 60 * 60);
        
        if (ageHours > MAX_AGE_HOURS) {
          if (stats.isDirectory()) {
            fs.rmSync(filePath, { recursive: true });
          } else {
            fs.unlinkSync(filePath);
          }
          console.log(`Cleanup: removido ${filePath}`);
        }
      } catch (e) {
        console.error(`Erro ao limpar ${filePath}:`, e.message);
      }
    });
  });
};

setInterval(cleanupOldBuilds, 60 * 60 * 1000);

// Error handling middleware
app.use((err, req, res, next) => {
  console.error('Erro:', err);
  res.status(500).json({ 
    error: 'Erro interno do servidor',
    message: process.env.NODE_ENV === 'development' ? err.message : undefined
  });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`=================================`);
  console.log(` APK Builder API rodando!`);
  console.log(` Porta: ${PORT}`);
  console.log(`=================================`);
});