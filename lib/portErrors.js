function isPortConflictError(error) {
  if (!error) {
    return false;
  }

  const message = String(
    error.message || error.description || error || ''
  ).toLowerCase();

  const codes = [
    error.code,
    error.errno,
    error.name,
    error?.cause?.code,
    error?.cause?.errno,
  ];

  if (
    codes.includes('eaddrinuse') ||
    codes.includes('EADDRINUSE') ||
    codes.includes(-98) ||
    codes.includes(98)
  ) {
    return true;
  }

  return (
    message.includes('eaddrinuse') ||
    message.includes('address already in use')
  );
}

module.exports = {
  isPortConflictError,
};
