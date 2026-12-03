const supportedResourceTypes = new Set(['image', 'video', 'raw'])
const cleanupBatchSize = 10
const cleanupLeaseSeconds = 120

export function createCloudinaryCleanupService({ pool, destroyAsset }) {
  let interval = null
  let activeRun = null

  async function enqueue(publicId, resourceType, client = pool) {
    if (!publicId) return
    if (typeof publicId !== 'string' || !supportedResourceTypes.has(resourceType)) {
      throw new Error('Invalid Cloudinary cleanup job.')
    }

    await client.query(
      `INSERT INTO cloudinary_cleanup_jobs (public_id, resource_type)
       VALUES ($1, $2)
       ON CONFLICT (public_id, resource_type) DO NOTHING`,
      [publicId, resourceType],
    )
  }

  async function claimJobs() {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const result = await client.query(
        `WITH candidates AS (
           SELECT id
           FROM cloudinary_cleanup_jobs
           WHERE completed_at IS NULL
             AND next_attempt_at <= clock_timestamp()
             AND (locked_until IS NULL OR locked_until < clock_timestamp())
           ORDER BY next_attempt_at, id
           LIMIT $1
           FOR UPDATE SKIP LOCKED
         )
         UPDATE cloudinary_cleanup_jobs job
         SET locked_until = clock_timestamp() + ($2 * INTERVAL '1 second'),
             attempt_count = job.attempt_count + 1
         FROM candidates
         WHERE job.id = candidates.id
         RETURNING job.id::text, job.public_id, job.resource_type,
                   job.attempt_count`,
        [cleanupBatchSize, cleanupLeaseSeconds],
      )
      await client.query('COMMIT')
      return result.rows
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }

  async function processJob(job) {
    try {
      const references = await pool.query(
        `SELECT EXISTS (
           SELECT 1
           FROM users
           WHERE $2::text = 'image'
             AND profile_image_public_id = $1
           UNION ALL
           SELECT 1
           FROM message_attachments
           WHERE cloudinary_public_id = $1
             AND COALESCE(cloudinary_resource_type, 'image') = $2
         ) AS is_referenced`,
        [job.public_id, job.resource_type],
      )

      if (references.rows[0].is_referenced) {
        await pool.query(
          `UPDATE cloudinary_cleanup_jobs
           SET locked_until = NULL,
               next_attempt_at = clock_timestamp() + INTERVAL '5 minutes',
               last_error = 'Asset is still referenced in PostgreSQL.'
           WHERE id = $1::bigint AND completed_at IS NULL`,
          [job.id],
        )
        return
      }

      await destroyAsset(job.public_id, job.resource_type)
      await pool.query(
        `UPDATE cloudinary_cleanup_jobs
         SET completed_at = clock_timestamp(),
             locked_until = NULL,
             last_error = NULL
         WHERE id = $1::bigint AND completed_at IS NULL`,
        [job.id],
      )
    } catch (error) {
      const backoffSeconds = Math.min(
        60 * (2 ** Math.min(Number(job.attempt_count), 10)),
        24 * 60 * 60,
      )
      try {
        await pool.query(
          `UPDATE cloudinary_cleanup_jobs
           SET locked_until = NULL,
               next_attempt_at = clock_timestamp() + ($2 * INTERVAL '1 second'),
               last_error = $3
           WHERE id = $1::bigint AND completed_at IS NULL`,
          [job.id, backoffSeconds, String(error.message || error).slice(0, 2000)],
        )
      } catch (queueError) {
        console.error(
          `Unable to reschedule Cloudinary cleanup job ${job.id}:`,
          queueError.message,
        )
      }
      console.error(`Cloudinary cleanup job ${job.id} will be retried:`, error.message)
    }
  }

  async function runBatch() {
    const jobs = await claimJobs()
    for (const job of jobs) {
      await processJob(job)
    }
  }

  function processPendingJobs() {
    if (!activeRun) {
      activeRun = runBatch()
        .catch((error) => {
          console.error('Unable to process Cloudinary cleanup jobs:', error.message)
        })
        .finally(() => {
          activeRun = null
        })
    }
    return activeRun
  }

  function start() {
    if (interval) return
    interval = setInterval(processPendingJobs, 15_000)
    interval.unref()
    processPendingJobs()
  }

  async function stop() {
    if (interval) {
      clearInterval(interval)
      interval = null
    }
    if (activeRun) await activeRun
  }

  return { enqueue, start, stop, processPendingJobs }
}
