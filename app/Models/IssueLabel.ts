import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/** A label applied to an issue or pull request. */
export default defineModel({
  name: 'IssueLabel',
  table: 'issue_labels',
  primaryKey: 'id',
  autoIncrement: true,

  indexes: [
    { name: 'issue_labels_repository_index', columns: ['repository_id'] },
    { name: 'issue_labels_issue_index', columns: ['issue_id', 'label_id'] },
    // Unique: a label is on an issue or it is not. Two saves racing used to
    // leave the pair twice, and the label showed twice on the issue.
    //
    // Beside the index above rather than replacing it, because the generator
    // drops indexes before creating them and MySQL refuses to drop the one a
    // foreign key on `issue_id` is using. Redundant, and cheap on a join table.
    { name: 'issue_labels_issue_label_unique', columns: ['issue_id', 'label_id'], unique: true },
  ],

  traits: {
    useTimestamps: true,
    useSeeder: { count: 40 },
  },

  belongsTo: ['Issue', { model: 'RepositoryLabel', foreignKey: 'label_id' }],

  attributes: {
    issue_id: {
      order: 1,
      fillable: true,
      validation: { rule: schema.number().required() },
      factory: () => null,
    },

    label_id: {
      order: 2,
      fillable: true,
      validation: { rule: schema.number().required() },
      factory: () => null,
    },

    /**
     * The repository this belongs to, copied from its issue.
     *
     * Denormalized, and the duplication is the point: this is the column a
     * sharded keyspace routes on, and Vitess cannot follow a foreign key to
     * find it. Without it this table lands in the unsharded keyspace, and every
     * transaction touching it and its issue crosses keyspaces - the one
     * thing sharding by repository was chosen to avoid.
     *
     * Written where the row is created, from the parent already in hand.
     * `buddy db:keyspaces --check` is what notices when it is not.
     */
    repository_id: {
      order: 90,
      fillable: true,
      validation: { rule: schema.number() },
      factory: () => null,
    },
  },
} as const)
