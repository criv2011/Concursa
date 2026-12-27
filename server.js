const express = require('express');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.json());
app.use(express.static('public'));

const QUIZZES_FILE = path.join(__dirname, 'quizzes.json');

// Quiz inicial por si todavía no has creado ninguno
const DEFAULT_QUIZZES = [
  {
    id: 'demo-1',
    title: 'Quiz de Prueba',
    questions: [
      {
        text: '¿Qué tecnología estamos usando para conectar jugadores en tiempo real?',
        options: ['Socket.IO', 'Excel', 'PDF', 'Bluetooth'],
        correctIndex: 0,
        timeLimit: 15
      },
      {
        text: '¿Cuál es el planeta más grande del sistema solar?',
        options: ['Marte', 'Júpiter', 'Saturno', 'Venus'],
        correctIndex: 1,
        timeLimit: 15
      },
      {
        text: '¿Cuánto es 9 × 7?',
        options: ['56', '64', '63', '72'],
        correctIndex: 2,
        timeLimit: 12
      }
    ]
  }
];

function loadQuizzes() {
  if (!fs.existsSync(QUIZZES_FILE)) {
    fs.writeFileSync(QUIZZES_FILE, JSON.stringify(DEFAULT_QUIZZES, null, 2), 'utf8');
    return DEFAULT_QUIZZES;
  }
  try {
    return JSON.parse(fs.readFileSync(QUIZZES_FILE, 'utf8'));
  } catch {
    return DEFAULT_QUIZZES;
  }
}

function saveQuizzes(quizzes) {
  fs.writeFileSync(QUIZZES_FILE, JSON.stringify(quizzes, null, 2), 'utf8');
}

// Rutas HTTP para listar, crear y eliminar quizzes
app.get('/api/quizzes', (req, res) => {
  res.json(loadQuizzes());
});

app.post('/api/quizzes', (req, res) => {
  const { title, questions } = req.body;
  if (!title || !Array.isArray(questions) || questions.length === 0) {
    return res.status(400).json({ error: 'Agrega un título y al menos una pregunta.' });
  }
  const quizzes = loadQuizzes();
  const newQuiz = {
    id: 'quiz-' + Date.now(),
    title: title.trim(),
    questions
  };
  quizzes.push(newQuiz);
  saveQuizzes(quizzes);
  res.status(201).json(newQuiz);
});

app.delete('/api/quizzes/:id', (req, res) => {
  const quizzes = loadQuizzes().filter((q) => q.id !== req.params.id);
  saveQuizzes(quizzes);
  res.json({ ok: true });
});

// --- Lógica de partidas en tiempo real ---
const games = new Map();

function generatePin() {
  let pin;
  do {
    pin = String(Math.floor(100000 + Math.random() * 900000));
  } while (games.has(pin));
  return pin;
}

function getLeaderboard(game) {
  return [...game.players]
    .sort((a, b) => b.score - a.score)
    .map((p, index) => ({
      rank: index + 1,
      id: p.id,
      nickname: p.nickname,
      score: p.score
    }));
}

function finishCurrentQuestion(pin) {
  const game = games.get(pin);
  if (!game || game.state !== 'QUESTION') return;

  if (game.timer) {
    clearTimeout(game.timer);
    game.timer = null;
  }

  game.state = 'RESULTS';
  const q = game.questions[game.currentIndex];
  const counts = [0, 0, 0, 0];

  game.answers.forEach((ans) => {
    if (ans.optionIndex >= 0 && ans.optionIndex < 4) {
      counts[ans.optionIndex]++;
    }
  });

  const leaderboard = getLeaderboard(game);

  io.to(game.hostId).emit('game:results', {
    correctIndex: q.correctIndex,
    counts,
    top5: leaderboard.slice(0, 5),
    isLast: game.currentIndex >= game.questions.length - 1
  });

  game.players.forEach((player) => {
    const ans = game.answers.get(player.id);
    const rankInfo = leaderboard.find((item) => item.id === player.id);

    io.to(player.id).emit('player:question_result', {
      answered: Boolean(ans),
      correct: ans ? ans.isCorrect : false,
      pointsEarned: ans ? ans.points : 0,
      totalScore: player.score,
      rank: rankInfo ? rankInfo.rank : game.players.length
    });
  });
}

function sendQuestion(pin) {
  const game = games.get(pin);
  if (!game) return;

  if (game.currentIndex >= game.questions.length) {
    game.state = 'FINISHED';
    const leaderboard = getLeaderboard(game);
    io.to(pin).emit('game:finished', { leaderboard });
    return;
  }

  const q = game.questions[game.currentIndex];
  game.state = 'QUESTION';
  game.answers = new Map();
  game.questionStartTime = Date.now();

  io.to(pin).emit('game:question', {
    questionNumber: game.currentIndex + 1,
    totalQuestions: game.questions.length,
    text: q.text,
    options: q.options,
    timeLimit: q.timeLimit
  });

  game.timer = setTimeout(() => {
    finishCurrentQuestion(pin);
  }, q.timeLimit * 1000);
}

io.on('connection', (socket) => {
  socket.on('host:create_game', ({ quizId } = {}) => {
    const quizzes = loadQuizzes();
    const selectedQuiz = quizzes.find((q) => q.id === quizId) || quizzes[0];

    if (!selectedQuiz || selectedQuiz.questions.length === 0) {
      socket.emit('host:error', { message: 'No hay quizzes disponibles. Crea uno primero.' });
      return;
    }

    const pin = generatePin();
    games.set(pin, {
      hostId: socket.id,
      players: [],
      quizTitle: selectedQuiz.title,
      questions: selectedQuiz.questions,
      currentIndex: -1,
      state: 'LOBBY',
      answers: new Map(),
      questionStartTime: 0,
      timer: null
    });
    socket.join(pin);
    socket.emit('host:game_created', { pin, quizTitle: selectedQuiz.title });
    console.log(`Sala creada (${selectedQuiz.title}) con PIN: ${pin}`);
  });

  socket.on('player:join', ({ pin, nickname }) => {
    const cleanPin = String(pin || '').trim();
    const cleanName = String(nickname || '').trim();
    const game = games.get(cleanPin);

    if (!game) {
      socket.emit('player:error', { message: 'Ese PIN no existe. Revísalo e intenta de nuevo.' });
      return;
    }
    if (game.state !== 'LOBBY') {
      socket.emit('player:error', { message: 'La partida ya comenzó.' });
      return;
    }
    if (!cleanName) {
      socket.emit('player:error', { message: 'Por favor escribe tu nombre.' });
      return;
    }

    const player = { id: socket.id, nickname: cleanName, score: 0 };
    game.players.push(player);
    socket.join(cleanPin);
    socket.data.pin = cleanPin;

    socket.emit('player:joined', { pin: cleanPin, nickname: cleanName });
    io.to(game.hostId).emit('lobby:update', { players: game.players });
  });

  socket.on('host:start_game', ({ pin }) => {
    const game = games.get(pin);
    if (!game || game.hostId !== socket.id) return;
    if (game.players.length === 0) {
      socket.emit('host:error', { message: 'Necesitas al menos 1 jugador conectado.' });
      return;
    }
    game.currentIndex = 0;
    sendQuestion(pin);
  });

  socket.on('host:next_question', ({ pin }) => {
    const game = games.get(pin);
    if (!game || game.hostId !== socket.id) return;
    game.currentIndex++;
    sendQuestion(pin);
  });

  socket.on('player:answer', ({ optionIndex }) => {
    const pin = socket.data.pin;
    const game = games.get(pin);
    if (!game || game.state !== 'QUESTION') return;
    if (game.answers.has(socket.id)) return;

    const player = game.players.find((p) => p.id === socket.id);
    if (!player) return;

    const q = game.questions[game.currentIndex];
    const elapsedMs = Date.now() - game.questionStartTime;
    const timeLimitMs = q.timeLimit * 1000;
    const remainingMs = Math.max(0, timeLimitMs - elapsedMs);

    const isCorrect = optionIndex === q.correctIndex;
    const points = isCorrect ? Math.round(500 + 500 * (remainingMs / timeLimitMs)) : 0;

    player.score += points;
    game.answers.set(socket.id, { optionIndex, isCorrect, points });

    socket.emit('player:answer_received');
    io.to(game.hostId).emit('host:answer_count', {
      answered: game.answers.size,
      total: game.players.length
    });

    if (game.answers.size >= game.players.length) {
      finishCurrentQuestion(pin);
    }
  });

  socket.on('disconnect', () => {
    const pin = socket.data.pin;
    if (pin && games.has(pin)) {
      const game = games.get(pin);
      if (game.state === 'LOBBY') {
        game.players = game.players.filter((p) => p.id !== socket.id);
        io.to(game.hostId).emit('lobby:update', { players: game.players });
      }
    }
  });
});

const PORT = process.env.PORT || 3000;
// '0.0.0.0' permite que celulares en el mismo Wi-Fi se conecten
server.listen(PORT, '0.0.0.0', () => {
  console.log(`Concursa corriendo en http://localhost:${PORT}`);
});