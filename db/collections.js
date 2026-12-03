let usersCollection;
let servicesCollection;
let appointmentsCollection;
let transactionsCollection;

export function initCollections(database) {
  usersCollection = database.collection('user');
  servicesCollection = database.collection('services');
  appointmentsCollection = database.collection('appointments');
  transactionsCollection = database.collection('transactions');
}

export function getCollections() {
  return {
    usersCollection,
    servicesCollection,
    appointmentsCollection,
    transactionsCollection,
  };
}
