
const multer = require('multer');

const parser = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 50 * 1024 * 1024,
  },
  fileFilter: (req, file, cb) => {
    if (!file.mimetype) {
      return cb(new Error('Invalid file'), false);
    }

    if (file.mimetype.startsWith('image/')) {
      return cb(null, true);
    }

    if (file.mimetype.startsWith('video/')) {
      return cb(null, true);
    }

    return cb(new Error('Only image or video files are allowed!'), false);
  },
});

module.exports = parser;